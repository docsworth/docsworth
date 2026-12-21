import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadConfig } from "../src/core/config.js";
import { GitHubClient } from "../src/core/github.js";
import { IdentityProvider } from "../src/core/identity.js";
import { createMcpServer } from "../src/core/mcp/server.js";
import { KnowledgeService } from "../src/core/service.js";
import { parseRecord, RECORDS_BRANCH, recordPath } from "../src/core/verifications.js";
import { recordsAreDefault, recordVerification } from "../src/core/writes.js";
import { FakeGitHub } from "./fake-github.js";
import { acmeOnGitHub, NOW } from "./helpers.js";

// Verifying a canonical page writes a record on the records branch and opens no PR. Never the
// default branch: the branch is created as an orphan and only fast-forwarded, and refused where
// either the config or GitHub calls it the default.

const SCALE = { id: "rb-scale-cluster", path: "knowledge/runbooks/scale-k8s-cluster.md" };
const USERS = {
  alice: { login: "alice", teams: ["platform"], push: true },
  sam: { login: "sam", teams: ["security"], push: true },
  pat: { login: "pat", teams: ["payments"], push: true },
};

let acme: ReturnType<typeof acmeOnGitHub>;
let gh: FakeGitHub;
beforeEach(() => {
  acme = acmeOnGitHub();
  gh = new FakeGitHub("acme/knowledge", "acme", USERS, acme.root);
});
afterEach(() => {
  acme.cleanup();
  expect(gh.violations).toEqual([]);
});

type Fetch = (url: string, init?: RequestInit) => Promise<Response>;
const service = (token: string, fetch: Fetch = gh.fetch) => new KnowledgeService(acme.root, new IdentityProvider(loadConfig(acme.root), new GitHubClient(token, { fetch, sleep: async () => {} })), () => NOW);
const recordOn = (id: string) => {
  const text = gh.file(recordPath(id), RECORDS_BRANCH);
  return text === undefined ? undefined : parseRecord(Buffer.from(text, "utf8"));
};
/** The git writes a call made: blobs, trees, commits and refs. */
const gitWrites = () => gh.requests.filter((q) => q.method !== "GET" && /\/git\//.test(q.path));
/** Push to the records branch just before Docsworth moves it, `times` times: another verify landing first. */
const racing = (times: number): Fetch => {
  let left = times;
  return async (input, init) => {
    if (left > 0 && init?.method === "PATCH" && String(input).includes(`/git/refs/heads/${RECORDS_BRANCH}`)) {
      left--;
      gh.push(RECORDS_BRANCH, `pages/elsewhere-${left}.json`, "{}\n");
    }
    return gh.fetch(input, init);
  };
};

describe("verify a canonical page: a record, no PR", () => {
  it("writes the record on an orphan records branch, opens no PR, and leaves main as it was", async () => {
    const main = gh.heads.get("main");
    const r = await service("alice").verify({ id: SCALE.id });
    const head = gh.heads.get(RECORDS_BRANCH)!;
    expect(r).toEqual({
      id: SCALE.id,
      last_verified: "2026-11-02",
      recorded: { branch: RECORDS_BRANCH, commit: head, url: `https://github.com/acme/knowledge/blob/${head}/pages/${SCALE.id}.json` },
    });
    expect(gh.pulls).toEqual([]);
    expect(gh.heads.get("main")).toBe(main);
    expect(gh.commits.get(head)?.parent).toBeNull();
    expect(recordOn(SCALE.id)).toEqual({ format: 1, ...SCALE, verified: "2026-11-02", by: "alice", team: "platform", commit: main });
    expect(gh.file(SCALE.path)).toContain("last_verified: 2026-08-01");
  });

  it("fast-forwards the branch for the next one, keeping the records before it", async () => {
    await service("alice").verify({ id: SCALE.id });
    const first = gh.heads.get(RECORDS_BRANCH)!;
    await service("alice").verify({ id: "rb-deploy-prod" });
    const second = gh.heads.get(RECORDS_BRANCH)!;
    expect(gh.commits.get(second)?.parent).toBe(first);
    expect(recordOn(SCALE.id)?.by).toBe("alice");
    expect(recordOn("rb-deploy-prod")?.id).toBe("rb-deploy-prod");
  });

  it("moves one ref per verify: created the first time, fast-forwarded after", async () => {
    await service("alice").verify({ id: SCALE.id });
    await service("alice").verify({ id: "rb-deploy-prod" });
    const refs = gh.requests.filter((q) => /\/git\/refs/.test(q.path) && q.method !== "GET").map((q) => `${q.method} ${q.path.replace(/^\/repos\/acme\/knowledge/, "")}`);
    expect(refs).toEqual(["POST /git/refs", `PATCH /git/refs/heads/${RECORDS_BRANCH}`]);
    expect(gh.requests.find((q) => q.method === "POST" && /\/git\/refs$/.test(q.path))?.body).toMatchObject({ ref: `refs/heads/${RECORDS_BRANCH}` });
  });

  it("the server that wrote it counts it at once: the page is citable again", async () => {
    const s = service("alice");
    expect(await s.read({ id: SCALE.id, include_stale: true })).toMatchObject({ citable: false });
    await s.verify({ id: SCALE.id });
    expect(await s.read({ id: SCALE.id })).toMatchObject({ citable: true, last_verified: "2026-11-02" });
  });

  it("builds on the branch as it is when another verify lands first", async () => {
    await service("alice").verify({ id: "rb-deploy-prod" });
    await service("alice", racing(1)).verify({ id: SCALE.id });
    expect(recordOn(SCALE.id)?.by).toBe("alice");
    expect(recordOn("rb-deploy-prod")?.by).toBe("alice");
    expect(gh.file("pages/elsewhere-0.json", RECORDS_BRANCH)).toBe("{}\n");
  });

  it("answers unavailable, through MCP, when the branch keeps moving", async () => {
    await service("alice").verify({ id: "rb-deploy-prod" });
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await createMcpServer(service("alice", racing(3))).connect(serverSide);
    const client = new Client({ name: "verify-record-test", version: "0" });
    await client.connect(clientSide);
    try {
      const r = await client.callTool({ name: "verify", arguments: { id: SCALE.id } });
      expect(r.isError).toBe(true);
      expect(r.structuredContent).toEqual({ error: { code: "unavailable", message: `${RECORDS_BRANCH} kept moving while the record was written; try again` } });
      expect(recordOn(SCALE.id)).toBeUndefined();
    } finally {
      await client.close();
    }
  });

  it("writes one page's records one after the other, so the server remembers the last one written (Codex, branch review)", async () => {
    // The first verify's blob is held: its write can't finish, so its answer can't either.
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    let first = true;
    let blobs = 0;
    const holding: Fetch = async (url, init) => {
      if (init?.method === "POST" && url.endsWith("/git/blobs")) {
        blobs++;
        if (first) {
          first = false;
          await held;
        }
      }
      return gh.fetch(url, init);
    };
    const s = service("alice", holding);
    const a = s.verify({ id: SCALE.id });
    for (let i = 0; i < 50 && first; i++) await new Promise((r) => setTimeout(r, 10));
    const b = s.verify({ id: SCALE.id });
    await new Promise((r) => setTimeout(r, 100));
    // The second waits for the first: one blob asked for so far.
    expect(blobs).toBe(1);
    release();
    const [ra, rb] = await Promise.all([a, b]);
    if (!("recorded" in ra) || !("recorded" in rb)) throw new Error("both record");
    expect(gh.commits.get(rb.recorded.commit)?.parent).toBe(ra.recorded.commit);
    const remembered = (s as unknown as { loader: { remembered: Map<string, { written: string }> } }).loader.remembered;
    expect([...remembered.values()].map((r) => r.written)).toEqual([rb.recorded.commit]);
  });

  it("answers GitHub's refusal at once when the branch didn't move: a ruleset's, not a race (self-review)", async () => {
    await service("alice").verify({ id: "rb-deploy-prod" });
    const head = gh.heads.get(RECORDS_BRANCH);
    const blobs = () => gh.requests.filter((q) => q.method === "POST" && q.path.endsWith("/git/blobs")).length;
    const before = blobs();
    gh.faults.push({ method: "PATCH", path: /\/git\/refs\/heads\/docsworth\/verifications$/, when: "before", status: 422 });
    await expect(service("alice").verify({ id: SCALE.id })).rejects.toMatchObject({
      code: "unavailable",
      message: `GitHub refused to move ${RECORDS_BRANCH}, which hadn't moved (a ruleset on the branch may not let you update it): GitHub PATCH /repos/acme/knowledge/git/refs/heads/${RECORDS_BRANCH} → 422: fake: injected fault`,
    });
    expect(blobs() - before).toBe(1);
    expect(gh.heads.get(RECORDS_BRANCH)).toBe(head);
  });

  it("counts a write GitHub made though its answer was lost (self-review, round 2)", async () => {
    await service("alice").verify({ id: "rb-deploy-prod" });
    gh.faults.push({ method: "PATCH", path: /\/git\/refs\/heads\/docsworth\/verifications$/, when: "after", status: 502 });
    const s = service("alice");
    const r = await s.verify({ id: SCALE.id });
    if (!("recorded" in r)) throw new Error("a canonical page records");
    expect(r.recorded.commit).toBe(gh.heads.get(RECORDS_BRANCH));
    expect(recordOn(SCALE.id)?.by).toBe("alice");
    expect(await s.read({ id: SCALE.id })).toMatchObject({ citable: true });
  });

  it("says a write may or may not have landed when GitHub didn't answer and the branch didn't move", async () => {
    await service("alice").verify({ id: "rb-deploy-prod" });
    const head = gh.heads.get(RECORDS_BRANCH);
    gh.faults.push({ method: "PATCH", path: /\/git\/refs\/heads\/docsworth\/verifications$/, when: "before", status: 0 });
    await expect(service("alice").verify({ id: SCALE.id })).rejects.toMatchObject({
      code: "unavailable",
      message: `the record of \`${SCALE.id}\` may or may not be on ${RECORDS_BRANCH}: GitHub didn't say it moved the branch; check the branch before verifying again`,
    });
    expect(gh.heads.get(RECORDS_BRANCH)).toBe(head);
  });

  it("names the records it serves from memory in the snapshot, beside the ref's commit (self-review, round 2)", async () => {
    const s = service("alice");
    expect(s.snapshot()).toMatchObject({ records: null });
    expect(s.snapshot()).not.toHaveProperty("records_pending");
    const r = await s.verify({ id: SCALE.id });
    if (!("recorded" in r)) throw new Error("a canonical page records");
    expect(s.snapshot()).toMatchObject({ records: null, records_pending: [r.recorded.commit] });
  });

  it("writes no record dated after today, whatever day the server answers as of (self-review, round 3)", async () => {
    const ahead = new Date(Date.now() + 30 * 86_400_000);
    const s = new KnowledgeService(acme.root, new IdentityProvider(loadConfig(acme.root), new GitHubClient("alice", { fetch: gh.fetch })), () => ahead);
    await expect(s.verify({ id: SCALE.id })).rejects.toMatchObject({
      code: "unavailable",
      message: `this server answers as of ${ahead.toISOString().slice(0, 10)}, after today: verify records only today's date`,
    });
    expect(gitWrites()).toEqual([]);
  });

  it("is owner-only, and a non-owner writes nothing", async () => {
    await expect(service("sam").verify({ id: SCALE.id })).rejects.toMatchObject({ code: "forbidden", message: "only members of @acme/platform can verify `rb-scale-cluster`" });
    expect(gitWrites()).toEqual([]);
  });

  it.each([
    ["its owner", (t: string) => t.replace("owner_team: platform", "owner_team: security")],
    ["its status", (t: string) => t.replace("status: canonical", "status: draft")],
  ])("refuses when the default branch's page no longer matches the checkout (%s), writing nothing", async (_, change) => {
    gh.push("main", SCALE.path, change(gh.file(SCALE.path)!));
    const writes = gitWrites().length;
    await expect(service("alice").verify({ id: SCALE.id })).rejects.toMatchObject({
      code: "unavailable",
      message: "`rb-scale-cluster` on main no longer matches the server's checkout; update the checkout, then try again",
    });
    expect(gitWrites().length).toBe(writes);
    expect(gh.branches.has(RECORDS_BRANCH)).toBe(false);
  });
});

describe("never the default branch (R2)", () => {
  const refused = { code: "unavailable", message: `${RECORDS_BRANCH} is this repository's default branch: verify writes records only on a branch of their own` };

  it("refuses where the config names the records branch as the default, writing nothing", async () => {
    const cfg = join(acme.root, ".knowledge/config.yaml");
    writeFileSync(cfg, readFileSync(cfg, "utf8").replace("repo: acme/knowledge", `repo: acme/knowledge\n  default_branch: ${RECORDS_BRANCH}`));
    gh = new FakeGitHub("acme/knowledge", "acme", USERS, acme.root);
    await expect(service("alice").verify({ id: SCALE.id })).rejects.toMatchObject(refused);
    expect(gitWrites()).toEqual([]);
  });

  it("refuses where GitHub's default is the records branch though the config says main, writing nothing", async () => {
    const cfg = join(acme.root, ".knowledge/config.yaml");
    writeFileSync(cfg, readFileSync(cfg, "utf8").replace("repo: acme/knowledge", "repo: acme/knowledge\n  default_branch: main"));
    gh = new FakeGitHub("acme/knowledge", "acme", USERS, acme.root, { defaultBranch: RECORDS_BRANCH });
    await expect(service("alice").verify({ id: SCALE.id })).rejects.toMatchObject(refused);
    expect(gitWrites()).toEqual([]);
  });
});

describe("what agents are told verify does (R15)", () => {
  it("the tool's description and the server's instructions say where a record goes, and never the default branch", async () => {
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await createMcpServer(service("alice")).connect(serverSide);
    const client = new Client({ name: "verify-record-test", version: "0" });
    await client.connect(clientSide);
    try {
      const verify = (await client.listTools()).tools.find((t) => t.name === "verify")!;
      expect(verify.title).toBe("Verify a page (owner only)");
      expect(verify.description).toContain("For a canonical page it records the verification at once, with no PR, on the `docsworth/verifications` branch (never the default branch)");
      expect(verify.description).toContain("For a draft it opens a PR that makes it canonical and sets last_verified to today, so agents can cite it once that PR is merged; it looks first for a verify PR open on the page, and where it finds one it opens no other and names that one; a deprecated page is refused.");
      expect(verify.description).not.toMatch(/by opening a PR that sets last_verified/);
      expect(client.getInstructions()).toContain("`verify` records an owner's verification on a branch of its own; neither changes the default branch.");
      expect(client.getInstructions()).not.toContain("`propose_edit` and `verify` only open pull requests");
    } finally {
      await client.close();
    }
  });
});

describe("the fake's own rule for the records branch", () => {
  it("still records a move of it without force: false, and a move of any other branch that isn't a PR's", async () => {
    await service("alice").verify({ id: SCALE.id });
    const head = gh.heads.get(RECORDS_BRANCH)!;
    const patch = (branch: string, body: Record<string, unknown>) =>
      gh.fetch(`https://api.github.com/repos/acme/knowledge/git/refs/heads/${branch}`, { method: "PATCH", headers: { authorization: "Bearer alice" }, body: JSON.stringify(body) });
    await patch(RECORDS_BRANCH, { sha: head });
    await patch("feature", { sha: head, force: false });
    // A PR's branch created at a root commit: no Docsworth write does that.
    await gh.fetch("https://api.github.com/repos/acme/knowledge/git/refs", { method: "POST", headers: { authorization: "Bearer alice" }, body: JSON.stringify({ ref: "refs/heads/docsworth/propose/x-20261102T120000-abcdef", sha: head }) });
    expect(gh.violations).toEqual([
      `PATCH ${RECORDS_BRANCH} without force: false`,
      "PATCH feature, the head of no open Docsworth PR of alice",
      "POST refs creates docsworth/propose/x-20261102T120000-abcdef at a root commit",
    ]);
    gh.violations.length = 0;
  });
});

describe("recordVerification on its own", () => {
  it("refuses the records branch as the default branch, by any name it's given, before any request", async () => {
    const before = gh.requests.length;
    const write = recordVerification(new GitHubClient("alice", { fetch: gh.fetch }), { repo: "acme/knowledge", defaults: ["main", RECORDS_BRANCH], id: SCALE.id, content: "{}\n", message: "m" });
    await expect(write).rejects.toThrow(recordsAreDefault);
    expect(gh.requests.length).toBe(before);
  });
});

describe("a draft keeps the PR (Q3)", () => {
  it("verifying a draft opens a PR that bumps last_verified, and writes no record", async () => {
    const r = await service("pat").verify({ id: "rb-payments-chargeback" });
    expect(r).toMatchObject({ pr_url: "https://github.com/acme/knowledge/pull/1", last_verified: "2026-11-02" });
    expect(gh.pulls[0]?.title).toBe("Verify: Respond to a chargeback dispute (2026-11-02)");
    expect(gh.branches.has(RECORDS_BRANCH)).toBe(false);
  });
});
