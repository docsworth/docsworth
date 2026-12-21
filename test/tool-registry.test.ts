import { createHash } from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, describe, expect, it } from "vitest";
import { LOCAL_IDENTITY } from "../src/core/identity.js";
import { createMcpServer } from "../src/core/mcp/server.js";
import { INSTRUCTIONS, LOCAL_INSTRUCTIONS, LOCAL_WRITE_TOOLS } from "../src/core/mcp/text.js";
import { toolRefusal } from "../src/core/policy.js";
import { KnowledgeService } from "../src/core/service.js";
import { FIELD_CHECKS, TOOLS, toolSpec, WRITE_TOOLS } from "../src/core/tool-registry.js";
import { acmeOnGitHub, copyAcme, fixedIdentity, NOW } from "./helpers.js";

const cleanups: (() => void)[] = [];
afterEach(() => cleanups.splice(0).forEach((c) => c()));

describe("tool registry", () => {
  it("names exactly the tools a stdio server registers", async () => {
    const acme = copyAcme();
    cleanups.push(acme.cleanup);
    const service = new KnowledgeService(acme.root, fixedIdentity(LOCAL_IDENTITY), () => NOW);
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await createMcpServer(service).connect(serverSide);
    const client = new Client({ name: "registry-test", version: "0" });
    await client.connect(clientSide);
    cleanups.push(() => void client.close());
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual(TOOLS.filter((t) => t.surface === "all").map((t) => t.name).sort());
    // A tool that writes is annotated as one, and the other way round.
    for (const t of tools) expect(t.annotations?.readOnlyHint === true).toBe(!WRITE_TOOLS.has(t.name));
  });

  // R16: GitHub mode's words are byte for byte what they were before local mode had its own (pro's
  // bench reads INSTRUCTIONS through the host facade); local mode says where writes land.
  it("tells agents GitHub mode's text unchanged, and local mode's own", async () => {
    const listed = async (github: boolean) => {
      const acme = github ? acmeOnGitHub() : copyAcme();
      cleanups.push(acme.cleanup);
      const service = new KnowledgeService(acme.root, fixedIdentity(LOCAL_IDENTITY), () => NOW);
      cleanups.push(() => service.close());
      const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
      await createMcpServer(service).connect(serverSide);
      const client = new Client({ name: "text-test", version: "0" });
      await client.connect(clientSide);
      cleanups.push(() => void client.close());
      const { tools } = await client.listTools();
      const text = Object.fromEntries(tools.filter((t) => ["propose_edit", "draft_page", "verify"].includes(t.name)).map((t) => [t.name, { title: t.title, description: t.description }]));
      return { instructions: client.getInstructions() ?? "", text };
    };
    const sha = (s: string | undefined) => createHash("sha256").update(s ?? "").digest("hex");
    const github = await listed(true);
    expect(github.instructions).toBe(INSTRUCTIONS);
    expect(sha(github.instructions)).toBe("81cd8bb69b7aa9498cee14cf942bddf8dbccc651eda25e5c5744fcb31a353185");
    expect(Object.fromEntries(Object.entries(github.text).map(([k, v]) => [k, [sha(v.title), sha(v.description)]]))).toEqual({
      propose_edit: ["288e8d19f67c7f42ce2ae8b346f0d2f32153f9b281eef30e951189f5e012514f", "b6436d9d407c653abed0885e78ff052408a427635320340749d8246e8eb70053"],
      draft_page: ["26b6c19befd087557b8a7e28f422122df6823fa444b47afab5b795f6dc942144", "813a392687e36c233516f233779d423a1896157315615aca0396255d77f087c3"],
      verify: ["b652c017bd4b0a7beb8a2f7ef1d171afac058bf5ba698db2c3862d0aa3264976", "475c981dc9a25422d2e60389f56353cead72a207ddbcb5d63ecbda06eb79e3e2"],
    });
    const local = await listed(false);
    expect(local.instructions).toBe(LOCAL_INSTRUCTIONS);
    expect(local.instructions).toContain("`propose_edit` and `draft_page` change its files at once");
    expect(local.text).toEqual(Object.fromEntries(Object.entries(LOCAL_WRITE_TOOLS).map(([k, v]) => [k, { ...v }])));
    expect(local.text.propose_edit!.description).toContain("old\u2192new replacements");
    for (const t of Object.values(local.text)) expect(t.description).not.toMatch(/pull request against|opens a PR/);
  });

  it("has a shape check for every argument it lets the audit log record", () => {
    for (const t of TOOLS) for (const f of t.auditFields) expect(FIELD_CHECKS[f], `${t.name}.${f}`).toBeTypeOf("function");
  });

  it("checks the web app's view arguments before the audit log records them", () => {
    const ok = (f: string, v: unknown) => FIELD_CHECKS[f]!(v);
    expect([ok("around", "rb-deploy-prod"), ok("around", "Not An Id"), ok("around", 7)]).toEqual([true, false, false]);
    expect([ok("with_acl", "security"), ok("with_acl", "internal"), ok("with_acl", "../x"), ok("with_acl", true)]).toEqual([true, true, false, false]);
    expect([ok("all", true), ok("all", "yes"), ok("recent_all", false), ok("recent_all", 1)]).toEqual([true, false, true, false]);
    expect([ok("drafts_all", true), ok("drafts_all", "true")]).toEqual([true, false]);
    expect([ok("commit", "a".repeat(40)), ok("commit", "b".repeat(64)), ok("commit", "a".repeat(41)), ok("commit", "A".repeat(40)), ok("commit", "abc1234")]).toEqual([true, true, false, false, false]);
    expect(["canonical", "draft", "deprecated", "overdue", "due_soon", "stale", 3].map((v) => ok("status", v))).toEqual([true, true, true, true, true, false, false]);
    expect(["title", "changed", "due", "owner", null].map((v) => ok("sort", v))).toEqual([true, true, true, false, false]);
  });

  it("records where a write landed: the PR it opened, or the file it changed in the folder (local mode)", () => {
    const returned = (name: string, sc: Record<string, unknown>) => toolSpec(name)!.returned(sc);
    const pr = { pr_url: "https://github.com/acme/knowledge/pull/1", pr_number: 1, branch: "docsworth/propose/x" };
    expect(returned("propose_edit", pr)).toEqual({ pr_url: pr.pr_url });
    const applied = { applied: true, id: "rb-x", path: "knowledge/runbooks/x.md", status: "draft", history: null };
    expect(returned("propose_edit", applied)).toEqual({ applied_path: "knowledge/runbooks/x.md" });
    expect(returned("verify", { ...applied, status: "canonical", last_verified: "2026-11-02" })).toEqual({ applied_path: "knowledge/runbooks/x.md" });
    expect(returned("draft_page", applied)).toEqual({ returned: ["rb-x"], applied_path: "knowledge/runbooks/x.md" });
    // A path not said as applied is no write's.
    expect(returned("propose_edit", { path: "knowledge/runbooks/x.md" })).toEqual({});
  });

  it("records the pages each view returned, and only those", () => {
    const returned = (name: string, sc: Record<string, unknown>) => toolSpec(name)!.returned(sc);
    expect(returned("ui_tree", { index: { id: "index" }, pages: [{ id: "a" }], dirs: ["runbooks"] })).toEqual({ returned: ["index", "a"] });
    expect(returned("ui_pages", { pages: [{ id: "a" }, { id: "b" }], teams: [{ team: "x" }] })).toEqual({ returned: ["a", "b"] });
    expect(returned("ui_backlinks", { pages: [{ id: "a" }] })).toEqual({ returned: ["a"] });
    expect(returned("ui_overview", { due_soon: [{ id: "a" }], stale: [{ id: "b" }], recent: [{ id: "c" }] })).toEqual({ returned: ["a", "b", "c"] });
    for (const name of ["ui_history", "ui_gone", "ui_sources"]) expect(returned(name, { checked: true })).toEqual({});
    // A change's sides name the pages their supersedes lists.
    expect(returned("ui_history", { before: { fields: { supersedes: ["a"] } }, after: { fields: { supersedes: ["a", "b"] } } })).toEqual({ returned: ["a", "b"] });
    expect(returned("ui_history", { before: { withheld: true }, after: { absent: true } })).toEqual({});
    for (const name of ["ui_tree", "ui_pages", "ui_backlinks", "ui_history", "ui_gone", "ui_sources"]) expect(toolSpec(name)).toMatchObject({ surface: "http", write: false });
    // Discard: a person's write in local mode alone, answering to verify's policy, recorded where it landed.
    expect(toolSpec("ui_discard")).toMatchObject({ surface: "http", local: true, write: true, policy: "verify", auditFields: ["id"] });
    expect(toolSpec("ui_discard")!.returned({ applied: true, path: "knowledge/x.md" })).toEqual({ applied_path: "knowledge/x.md" });
    expect(TOOLS.filter((t) => t.local).map((t) => t.name)).toEqual(["ui_discard"]);
    // ui_page names the pages a waiting change's sides supersede, as a history's change does, once.
    const page = { id: "rb-x", links: { "knowledge/a.md": "a" }, verified: { change: { before: { fields: { supersedes: ["old", "a"] } }, after: { fields: { supersedes: ["old"] } } } } };
    expect(toolSpec("ui_page")!.returned(page)).toEqual({ returned: ["rb-x", "a", "old"] });
    expect(toolSpec("ui_page")!.returned({ id: "rb-x", links: { "knowledge/a.md": "a" } })).toEqual({ returned: ["rb-x", "a"] });
    expect(["ui_tree", "ui_pages", "ui_backlinks"].map((n) => toolSpec(n)!.policy)).toEqual(["list", "list", "list"]);
    expect(["ui_history", "ui_gone", "ui_sources"].map((n) => toolSpec(n)!.policy)).toEqual(["read", "read", "read"]);
  });

  it("knows no tool by a name that only looks like an object property", () => {
    for (const name of ["constructor", "__proto__", "toString", "hasOwnProperty"]) expect(toolSpec(name)).toBeUndefined();
  });

  it("makes the policy refuse a name that is no tool, so an unregistered tool fails closed", () => {
    const policy = { tools: {}, writes: "enabled", require_human_approval: false, include_stale: "allowed", identity_cache_seconds: 300 } as const;
    expect(toolRefusal(policy, "acme", "search", LOCAL_IDENTITY)).toBeNull();
    expect(toolRefusal(policy, "acme", "ui_secret", LOCAL_IDENTITY)).toBe("no tool called `ui_secret`");
    expect(toolRefusal(policy, "acme", "__proto__", LOCAL_IDENTITY)).toBe("no tool called `__proto__`");
  });
});
