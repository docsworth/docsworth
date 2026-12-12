import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, describe, expect, it } from "vitest";
import { LOCAL_IDENTITY } from "../src/core/identity.js";
import { createMcpServer } from "../src/core/mcp/server.js";
import { toolRefusal } from "../src/core/policy.js";
import { KnowledgeService } from "../src/core/service.js";
import { FIELD_CHECKS, TOOLS, toolSpec, WRITE_TOOLS } from "../src/core/tool-registry.js";
import { copyAcme, fixedIdentity, NOW } from "./helpers.js";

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

  it("has a shape check for every argument it lets the audit log record", () => {
    for (const t of TOOLS) for (const f of t.auditFields) expect(FIELD_CHECKS[f], `${t.name}.${f}`).toBeTypeOf("function");
  });

  it("checks the web app's view arguments before the audit log records them", () => {
    const ok = (f: string, v: unknown) => FIELD_CHECKS[f]!(v);
    expect([ok("around", "rb-deploy-prod"), ok("around", "Not An Id"), ok("around", 7)]).toEqual([true, false, false]);
    expect([ok("with_acl", "security"), ok("with_acl", "internal"), ok("with_acl", "../x"), ok("with_acl", true)]).toEqual([true, true, false, false]);
    expect([ok("all", true), ok("all", "yes"), ok("recent_all", false), ok("recent_all", 1)]).toEqual([true, false, true, false]);
    expect([ok("commit", "a".repeat(40)), ok("commit", "b".repeat(64)), ok("commit", "a".repeat(41)), ok("commit", "A".repeat(40)), ok("commit", "abc1234")]).toEqual([true, true, false, false, false]);
    expect(["canonical", "draft", "deprecated", "overdue", "due_soon", "stale", 3].map((v) => ok("status", v))).toEqual([true, true, true, true, true, false, false]);
    expect(["title", "changed", "due", "owner", null].map((v) => ok("sort", v))).toEqual([true, true, true, false, false]);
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
