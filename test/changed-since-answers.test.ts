import { spawnSync } from "node:child_process";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { describe, expect, it } from "vitest";
import type { Identity } from "../src/core/acl.js";
import { loadConfig } from "../src/core/config.js";
import { GitHubClient } from "../src/core/github.js";
import { IdentityProvider } from "../src/core/identity.js";
import { createMcpServer } from "../src/core/mcp/server.js";
import { type IdentitySource, KnowledgeService, RepoLoader } from "../src/core/service.js";
import { A, B, cleanups, CONFIG, doc, kb } from "./changed-fixture.js";
import { FakeGitHub } from "./fake-github.js";
import { fixedIdentity, NOW, readAndVerify } from "./helpers.js";

// What agents and people are given of a page that changed since it was verified, word for word,
// from a real checkout: and that a page that didn't is answered as it always was.

const who = (...teams: string[]): Identity => ({ mode: "github", login: "ana", teams: new Set(teams), repoAccess: true, canWrite: true });

function serve(root: string, identity: IdentitySource | Identity = who()) {
  const loader = new RepoLoader(root, { now: () => NOW });
  // The overview fetches comments in the background, which writes in `.git`: done before the folder goes.
  cleanups.push(() => loader.comments.settled());
  return new KnowledgeService(root, "get" in identity ? identity : fixedIdentity(identity), () => NOW, loader);
}

/** `service`'s tools as an agent calls them. */
async function agent(service: KnowledgeService) {
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await createMcpServer(service).connect(serverSide);
  const client = new Client({ name: "changed-test", version: "0" });
  await client.connect(clientSide);
  cleanups.push(() => void client.close());
  return async (name: string, args: Record<string, unknown> = {}) => (await client.callTool({ name, arguments: args })).structuredContent as Record<string, unknown>;
}

/** Two pages about deploys, verified on 1 October; `a` changed on the 10th. */
function edited() {
  const k = kb();
  k.put("2026-10-01", { [A]: doc("a", "Deploy with care.\n"), [B]: doc("b", "Deploy with a friend.\n") });
  k.put("2026-10-10", { [A]: doc("a", "Deploy at once.\n") });
  return k;
}
const ROW = { type: "guide", status: "canonical", owner_team: "platform", last_verified: "2026-10-01", due: "2026-12-30", sla_state: "fresh", citable: true };
const ROW_A = { id: "a", title: "a", path: A, ...ROW, changed_since_verified: true };
const ROW_B = { id: "b", title: "b", path: B, ...ROW };
const ENTRY = { id: "a", title: "a", path: A, owner_team: "platform", status: "canonical", due: "2026-12-30", reason: "changed", detail: "changed since it was verified on 2026-10-01" };

describe("a page that changed since it was verified", () => {
  it("agents: read, search and list say so and still give it as citable, and stale lists it", async () => {
    const ask = await agent(serve(edited().root));
    const rest = { review_every: "90d", acl: "internal", supersedes: [], applies_to: [], flags: [] };
    expect(await ask("read", { id: "a" })).toEqual({
      ...ROW_A,
      ...rest,
      content: "Deploy at once.\n",
      note: "Changed since it was verified on 2026-10-01: its owning team hasn't confirmed the page as it is now. You may still cite it; if you do, say that it changed since that date.",
    });
    expect(await ask("read", { id: "b" })).toEqual({ ...ROW_B, ...rest, content: "Deploy with a friend.\n" });

    const found = await ask("search", { query: "deploy" });
    expect((found.results as { id: string }[]).map(({ id, ...r }) => [id, "changed_since_verified" in r]).sort()).toEqual([["a", true], ["b", false]]);
    expect(found.note).toBe(
      "A result marked `changed_since_verified` changed after its `last_verified` date: its owning team hasn't confirmed it as it is now. You may still cite it; if you do, say that it changed since that date.",
    );
    // A search that returns none of them says nothing of it.
    expect(await ask("search", { query: "friend" })).not.toHaveProperty("note");
    expect(await ask("list")).toEqual({ path: ".", index: null, pages: [ROW_A, ROW_B], dirs: [] });
    expect(await ask("stale")).toEqual({ pages: [ENTRY] });
    expect(await ask("stale", { owner_team: "payments" })).toEqual({ pages: [] });
  });

  it("people: the page and the overview's list say so, and its counts are what they were", async () => {
    const service = serve(edited().root);
    expect(await service.uiPage({ id: "a" })).toMatchObject({ changed_since_verified: true, last_verified: "2026-10-01", citable: true });
    expect(await service.uiPage({ id: "b" })).not.toHaveProperty("changed_since_verified");
    expect(await service.uiOverview()).toMatchObject({ stale: [ENTRY], stale_total: 1, totals: { pages: 2, citable: 2, overdue: 0, due_soon: 0 } });
  });

  it("people: the overview counts a team's page that changed, and lists it on asking, so it taints nothing unasked", async () => {
    const k = kb();
    k.put("2026-10-01", { [A]: doc("a", "one\n", { acl: "platform" }), [B]: doc("b", "one\n") });
    k.put("2026-10-10", { [A]: doc("a", "two\n", { acl: "platform" }), [B]: doc("b", "two\n") });
    const ids = (o: { stale: { id: string }[] }) => o.stale.map((e) => e.id);
    const service = serve(k.root, who("platform"));
    const unasked = await service.uiOverview();
    expect([ids(unasked), unasked.stale_total, unasked.changed_others]).toEqual([["b"], 1, 1]);
    expect(await service.uiPage({ id: "b" })).not.toHaveProperty("blocked_by");
    const asked = await service.uiOverview({ changed_all: true });
    expect([ids(asked), asked.stale_total, asked.changed_others]).toEqual([["a", "b"], 2, 0]);
    expect(await service.uiPage({ id: "b" })).toMatchObject({ blocked_by: ["platform"] });
    // Someone who can't see it isn't told there's one.
    expect((await serve(k.root).uiOverview()).changed_others).toBe(0);
  });

  it("an owner who verifies it clears it at once, before a fetch brings the commit it was verified at", async () => {
    const k = edited();
    const gh = new FakeGitHub("acme/knowledge", "acme", { alice: { login: "alice", teams: ["platform"], push: true } }, k.root);
    const service = serve(k.root, new IdentityProvider(loadConfig(k.root), new GitHubClient("alice", { fetch: gh.fetch, sleep: async () => {} })));
    // The fetch after a verify, which nothing waits for: it fails here, as one does offline.
    Object.assign(service, { fetchRecords: async () => false });
    expect(await service.read({ id: "a" })).toHaveProperty("changed_since_verified");
    await readAndVerify(service, "a");
    expect(await service.read({ id: "a" })).not.toHaveProperty("changed_since_verified");
    expect(await service.stale()).toEqual({ pages: [] });
    expect(gh.violations).toEqual([]);
  });

  it("a page only a team sees is nobody else's to hear of", async () => {
    const k = kb();
    k.put("2026-10-01", { [A]: doc("a", "one\n", { acl: "platform" }), [B]: doc("b", "one\n") });
    k.put("2026-10-10", { [A]: doc("a", "two\n", { acl: "platform" }) });
    expect((await serve(k.root, who("platform")).stale()).pages.map((e) => e.id)).toEqual(["a"]);
    const outside = await agent(serve(k.root));
    expect(await outside("stale")).toEqual({ pages: [] });
    expect(await outside("list")).toMatchObject({ pages: [ROW_B] });
    expect(await outside("read", { id: "a" })).toEqual({ error: { code: "not_found", message: "no page with id `a`" } });
  });

  it("local mode: a change waits as a draft marked `pending`, never this as well", async () => {
    const k = kb(CONFIG.replace("  repo: acme/knowledge\n", ""));
    k.put("2026-10-01", { [A]: doc("a", "one\n") });
    const service = serve(k.root, { ...who("platform"), mode: "local" });
    await service.proposeEdit({ id: "a", body: "two\n", reason: "test" });
    expect(await service.read({ id: "a" })).toMatchObject({ pending: true, content: "one\n" });
    expect(await service.read({ id: "a" })).not.toHaveProperty("changed_since_verified");
    // Edited by hand, it's as citable as it was: a folder has no flag.
    k.write({ [A]: doc("a", "by hand\n") });
    service.reload();
    expect(await service.read({ id: "a" })).toMatchObject({ content: "by hand\n", citable: true });
    expect(await service.read({ id: "a" })).not.toHaveProperty("changed_since_verified");
  });

  it("docsworth stale lists it after the stale ones, and says of how many it can't tell", () => {
    const k = kb();
    const other = "knowledge/other.md";
    const odd = "knowledge/odd\u001b.md"; // a name a terminal would obey
    k.put("2026-10-01", { [A]: doc("a", "one\n"), [B]: doc("b", "one\n", { review_every: "14d" }), [other]: doc("other", "one\n", { acl: "platform" }) });
    k.put("2026-10-10", { [A]: doc("a", "two\n"), [B]: doc("b", "two\n", { review_every: "14d" }), [other]: doc("other", "two\n") });
    k.write({ [odd]: doc("odd", "one\n") });
    const run = (...args: string[]) => spawnSync(process.execPath, ["--import", "tsx", "src/cli.ts", "--as-of", "2026-11-02", "stale", k.root, ...args], { encoding: "utf8" });
    const text = run();
    expect(text.stdout.split("\n")).toEqual([
      "overdue    b                              @platform   due 2026-10-15, 18 days ago",
      "1 stale or unowned pages",
      "changed    a                              @platform   changed since it was verified on 2026-10-01",
      "1 page changed since being verified: still citable, and verifying it clears this",
      "",
    ]);
    expect(text.stderr).toBe(`docsworth: couldn't tell whether 2 citable pages changed since being verified:\n  knowledge/odd\\x1b.md: no commit has a file at that path yet\n  ${other}: had another audience when verified\n`);
    // Another team is told nothing of that page.
    expect(run("--owner-team", "payments").stderr).toBe("");
    expect((JSON.parse(run("--json").stdout) as { id: string; reason: string }[]).map((e) => [e.id, e.reason])).toEqual([["b", "overdue"], ["a", "changed"]]);
  }, 90_000);
});
