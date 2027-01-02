import { cpSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, describe, expect, it } from "vitest";
import type { Identity } from "../src/core/acl.js";
import { type AuditEvent, AuditLog, type AuditSink } from "../src/core/audit-log.js";
import { loadConfig } from "../src/core/config.js";
import { GitHubClient } from "../src/core/github.js";
import { IdentityProvider, LOCAL_IDENTITY } from "../src/core/identity.js";
import { localFilePath } from "../src/core/local-identity.js";
import { auditTransport } from "../src/core/mcp/audit-transport.js";
import { createMcpServer } from "../src/core/mcp/server.js";
import { loadRepo } from "../src/core/repo.js";
import { type ServeOptions, startServer } from "../src/core/serve/server.js";
import { KnowledgeService } from "../src/core/service.js";
import { toolSpec } from "../src/core/tool-registry.js";
import { computeSla } from "../src/core/sla.js";
import { FakeGitHub } from "./fake-github.js";
import { acmeOnGitHub, copyAcme, fixedIdentity, INDEX, makeRepo, NOW, page } from "./helpers.js";

const TOKEN = "u".repeat(43);
const UI_TOOLS = ["ui_attachment", "ui_backlinks", "ui_byline", "ui_capabilities", "ui_comment", "ui_comments", "ui_copy_links", "ui_dead_links", "ui_filters", "ui_folder", "ui_followed", "ui_for_you", "ui_gone", "ui_graph", "ui_history", "ui_link_check", "ui_link_targets", "ui_links_out", "ui_move_folder", "ui_my_changes", "ui_overview", "ui_page", "ui_page_prs", "ui_pages", "ui_pr_page", "ui_related", "ui_restore", "ui_search", "ui_since_verified", "ui_source_change", "ui_source_changes", "ui_sources", "ui_tasks", "ui_templates", "ui_titles", "ui_tree"];
/** The web app's views that answer to `read`, not `list`: a page's own. */
const UI_READ_TOOLS = ["ui_attachment", "ui_byline", "ui_comments", "ui_dead_links", "ui_for_you", "ui_gone", "ui_history", "ui_links_out", "ui_my_changes", "ui_page", "ui_page_prs", "ui_pr_page", "ui_since_verified", "ui_source_change", "ui_source_changes", "ui_sources", "ui_tasks"];
const STDIO_TOOLS = ["check_pr", "draft_page", "list", "propose_edit", "read", "report_problem", "search", "stale", "verify"];

class MemorySink implements AuditSink {
  readonly name = "memory";
  readonly events: AuditEvent[] = [];
  fail = false;
  constructor(readonly required = true) {}
  async write(e: AuditEvent): Promise<void> {
    if (this.fail) throw new Error("disk full");
    this.events.push(e);
  }
}

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

async function serveAt(root: string, opts: Partial<ServeOptions> & Pick<ServeOptions, "identity" | "who">) {
  const sink = new MemorySink();
  const audit = new AuditLog([sink], { session: "serve-run", server: { version: "test", repo: null, commit: null } }, () => NOW, () => {});
  const s = await startServer({ root, audit, includeQueries: false, now: () => NOW, port: 0, token: TOKEN, extensions: new Set(), webRoot: null, log: () => {}, ...opts });
  cleanups.push(() => s.close());
  return { s, sink };
}

async function httpClient(port: number) {
  const transport = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`), { requestInit: { headers: { authorization: `Bearer ${TOKEN}` } } });
  const client = new Client({ name: "docsworth-web", version: "0.0.1" });
  await client.connect(transport);
  cleanups.push(() => client.close());
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const r = await client.callTool({ name, arguments: args });
    return { isError: Boolean(r.isError), data: r.structuredContent as Record<string, any> };
  };
  return { client, call };
}

describe("a server that's stopped while someone saves", () => {
  /** A save that has reached the server and is being checked: it waits to be told whose it is, which `tell` does. */
  async function saving() {
    const acme = copyAcme();
    cleanups.push(acme.cleanup);
    const home = mkdtempSync(join(tmpdir(), "docsworth-saving-"));
    cleanups.push(() => rmSync(home, { recursive: true, force: true }));
    const env = { ...process.env, HOME: home, XDG_CONFIG_HOME: join(home, "config") };
    mkdirSync(join(home, "config/docsworth"), { recursive: true });
    writeFileSync(localFilePath(env), `name: Luke\nrepos:\n  - path: ${acme.root}\n    teams: [platform]\n`);
    const real = IdentityProvider.fromEnv(loadConfig(acme.root), env, {}, acme.root);
    const who = await real.get();
    let asked: Promise<void> | null = null;
    let [tell, reached] = [() => {}, () => {}];
    const wait = async () => {
      reached();
      await asked;
      return who;
    };
    const { s } = await serveAt(acme.root, { identity: Object.assign(Object.create(real) as IdentityProvider, { get: wait, fresh: wait }), who });
    const { call } = await httpClient(s.port);
    asked = new Promise((done) => (tell = done));
    const here = new Promise<void>((done) => (reached = done));
    const answer = call("propose_edit", { id: "rb-deploy-prod", append: "Written as the server stopped.", reason: "r" }).catch(() => null);
    await here;
    return { s, tell, answer, saved: () => readFileSync(join(acme.root, "knowledge/runbooks/deploy-production.md"), "utf8").includes("Written as the server stopped.") };
  }

  // The service stops whenever a folder is added to it, and after each update of the Mac app.
  it("has finished the save by then", async () => {
    const { s, tell, answer, saved } = await saving();
    setTimeout(tell, 200);
    await s.close();
    expect(saved()).toBe(true);
    await answer;
  });

  it("doesn't wait for ever for one that can't finish", async () => {
    const { s, tell, answer, saved } = await saving();
    await s.close();
    expect(saved()).toBe(false);
    tell();
    await answer;
  });
});

describe("ui tools: the HTTP surface and its policy (R4)", () => {
  it("are listed on HTTP sessions only, next to the stdio tools", async () => {
    const acme = copyAcme();
    cleanups.push(acme.cleanup);
    const { s } = await serveAt(acme.root, { identity: fixedIdentity(LOCAL_IDENTITY), who: LOCAL_IDENTITY });
    const { client } = await httpClient(s.port);
    // The acme copy is a folder in local mode, whose web app also discards a waiting change.
    expect((await client.listTools()).tools.map((t) => t.name).sort()).toEqual([...STDIO_TOOLS, ...UI_TOOLS, "ui_discard"].sort());

    const service = new KnowledgeService(acme.root, fixedIdentity(LOCAL_IDENTITY), () => NOW);
    const [c, sv] = InMemoryTransport.createLinkedPair();
    await createMcpServer(service).connect(sv);
    const stdio = new Client({ name: "agent", version: "1" });
    await stdio.connect(c);
    cleanups.push(() => stdio.close());
    expect((await stdio.listTools()).tools.map((t) => t.name).sort()).toEqual(STDIO_TOOLS);
  });

  it("records of a folder's move the folder it names and its new path, and nothing typed that's neither", async () => {
    const acme = acmeOnGitHub();
    cleanups.push(acme.cleanup);
    const gh = new FakeGitHub("acme/knowledge", "acme", { sam: { login: "sam", teams: ["platform"], push: true } }, acme.root);
    cleanups.push(() => expect(gh.violations).toEqual([]));
    const identity = new IdentityProvider(loadConfig(acme.root), new GitHubClient("sam", { fetch: gh.fetch }));
    const { s, sink } = await serveAt(acme.root, { identity, who: await identity.fresh() });
    const { call } = await httpClient(s.port);
    expect((await call("ui_move_folder", { from: "onboarding", to: "people/onboarding" })).data).toMatchObject({ preview: true, ready: true });
    await call("ui_move_folder", { from: "a-pasted-token", to: "a pasted token" });
    const moves = sink.events.filter((e) => e.tool === "ui_move_folder" && e.kind === "tool_call");
    expect(moves.map((e) => [e.outcome, e.args])).toEqual([
      ["ok", { from: "onboarding", to: "people/onboarding" }],
      ["error", { from: "<unknown>", to: "<invalid>" }],
    ]);
    expect(moves[0]!.returned?.toSorted()).toEqual(["index", "onb-backend", "onb-on-call"]);
  });

  it("ui_page shows a page that isn't citable with its text, labelled, where read leaves it out", async () => {
    const acme = copyAcme();
    cleanups.push(acme.cleanup);
    // `include_stale: denied` is about agents' `read`; the web app's page view isn't covered by
    // it (docs/security-model.md says so).
    const cfg = join(acme.root, ".knowledge/config.yaml");
    writeFileSync(cfg, `${readFileSync(cfg, "utf8")}policy:\n  include_stale: denied\n`);
    const { s } = await serveAt(acme.root, { identity: fixedIdentity(LOCAL_IDENTITY), who: LOCAL_IDENTITY });
    const { call } = await httpClient(s.port);
    const page = await call("ui_page", { id: "rb-scale-cluster" });
    expect(page.data).toMatchObject({ citable: false, flags: ["past_sla"], gate_reason: "past review date (due 2026-10-30), owned by platform" });
    expect(page.data.content).toMatch(/cluster autoscaler/);
    expect(page.data).not.toHaveProperty("note");
    const read = await call("read", { id: "rb-scale-cluster", include_stale: true });
    expect(read.isError).toBe(false);
    expect(read.data).not.toHaveProperty("content");
  });

  it("drop out with `list` when the policy refuses it, at startup and after a live change", async () => {
    const acme = copyAcme();
    cleanups.push(acme.cleanup);
    const cfg = join(acme.root, ".knowledge/config.yaml");
    const original = readFileSync(cfg, "utf8");
    writeFileSync(cfg, `${original}\npolicy:\n  tools:\n    list: { teams: [] }\n`);
    const { s } = await serveAt(acme.root, { identity: fixedIdentity(LOCAL_IDENTITY), who: LOCAL_IDENTITY });
    const { client, call } = await httpClient(s.port);
    const names = async () => (await client.listTools()).tools.map((t) => t.name);
    expect(await names()).not.toEqual(expect.arrayContaining(["list"]));
    for (const ui of UI_TOOLS.filter((t) => !UI_READ_TOOLS.includes(t) && !["ui_search", "ui_restore", "ui_move_folder", "ui_copy_links", "ui_comment", "ui_followed"].includes(t))) expect(await names()).not.toContain(ui);
    for (const ui of UI_READ_TOOLS) expect(await names()).toContain(ui); // they answer to read: ui_page, ui_page_prs, a page's history, gone files and sources, its attachments and the caller's PR's version
    expect(await names()).toContain("ui_search"); // and it to search
    expect(await names()).toContain("ui_restore"); // and it to propose_edit
    expect(await names()).toContain("ui_move_folder"); // and so does this
    expect(await names()).toContain("ui_copy_links"); // and it to draft_page
    expect(await names()).toContain("ui_comment"); // and it to comment, its own
    // Each view by the policy it answers to: `list`'s drop out; `read`'s and `search`'s stay.
    for (const ui of UI_TOOLS) expect(await names()).toEqual(toolSpec(ui)!.policy === "list" ? expect.not.arrayContaining([ui]) : expect.arrayContaining([ui]));
    expect(UI_TOOLS.filter((t) => toolSpec(t)!.policy === "read")).toEqual(UI_READ_TOOLS);
    // A disabled tool is refused by the SDK before any handler runs.
    expect((await call("ui_graph")).isError).toBe(true);

    // Lifted live: the next call's re-check enables them again.
    writeFileSync(cfg, original);
    await call("search", { query: "deploy" });
    await expect.poll(names).toEqual(expect.arrayContaining(UI_TOOLS));
    expect((await call("ui_graph")).isError).toBe(false);

    // And refused live again, with the policy's own words when called anyway.
    writeFileSync(cfg, `${original}\npolicy:\n  tools:\n    list: { teams: [] }\n`);
    await call("search", { query: "deploy" });
    await expect.poll(names).not.toContain("ui_overview");
  });

  it("name the policy entry they answer to when the service refuses them", async () => {
    const acme = copyAcme();
    cleanups.push(acme.cleanup);
    writeFileSync(join(acme.root, ".knowledge/config.yaml"), `${readFileSync(join(acme.root, ".knowledge/config.yaml"), "utf8")}\npolicy:\n  tools:\n    list: { teams: [] }\n`);
    const service = new KnowledgeService(acme.root, fixedIdentity(LOCAL_IDENTITY), () => NOW);
    for (const [method, tool] of [
      [() => service.uiGraph(), "ui_graph"],
      [() => service.uiOverview(), "ui_overview"],
      [() => service.uiCapabilities(), "ui_capabilities"],
    ] as const) {
      const err = await method().catch((e: unknown) => e as { code: string; message: string });
      expect(err).toMatchObject({ code: "forbidden", message: `policy disables \`list\` (which \`${tool}\` answers to) for everyone` });
    }
    writeFileSync(join(acme.root, ".knowledge/config.yaml"), `${readFileSync(join(acme.root, ".knowledge/config.yaml"), "utf8").replace(/\npolicy:[\s\S]*$/, "")}\npolicy:\n  tools:\n    read: { teams: [] }\n`);
    const err = await service.uiPage({ id: "rb-deploy-prod" }).catch((e: unknown) => e as { code: string; message: string });
    expect(err).toMatchObject({ code: "forbidden", message: "policy disables `read` (which `ui_page` answers to) for everyone" });
  });

  it("ui_page answers from the one look at the repo its read took: a change after it doesn't mix in", async () => {
    const acme = copyAcme();
    cleanups.push(acme.cleanup);
    const service = new KnowledgeService(acme.root, fixedIdentity(LOCAL_IDENTITY), () => NOW);
    const adr = "knowledge/decisions/ADR-0001-postgres-primary-store.md";
    // Right as the read returns, a page it links to goes and the config is touched, so the
    // next look at the repo reloads without it.
    const svc = service as unknown as { readWith: (...a: unknown[]) => Promise<unknown> };
    const readWith = svc.readWith.bind(service);
    let changed = false;
    svc.readWith = async (...a: unknown[]) => {
      const read = await readWith(...a);
      if (!changed) {
        rmSync(join(acme.root, adr));
        utimesSync(join(acme.root, ".knowledge/config.yaml"), new Date(), new Date(Date.now() + 60_000));
        changed = true;
      }
      return read;
    };
    const page = await service.uiPage({ id: "svc-payments" });
    expect(changed).toBe(true);
    expect(page.links).toMatchObject({ [adr]: "adr-0001" }); // as its content, read before the change, shows it
    // The change was real: the next answer, from a look after it, has no such link.
    expect((await service.uiPage({ id: "svc-payments" })).links).not.toHaveProperty(adr);
  });

  it("ui_page links what CommonMark links, link text with brackets in it too", async () => {
    const repo = makeRepo({ ...INDEX, "knowledge/a.md": page({ id: "a" }, "See [the [linked] guide](b.md) and [plain](b.md).\n"), "knowledge/b.md": page({ id: "b" }) });
    try {
      const links = (await new KnowledgeService(repo.root, fixedIdentity(LOCAL_IDENTITY), () => NOW).uiPage({ id: "a" })).links;
      expect(links).toEqual({ "knowledge/b.md": "b" });
      // The bracketed link alone: the regex the loader keeps doesn't read it.
      writeFileSync(join(repo.root, "knowledge/a.md"), page({ id: "a" }, "See [the [linked] guide](b.md).\n"));
      expect((await new KnowledgeService(repo.root, fixedIdentity(LOCAL_IDENTITY), () => NOW).uiPage({ id: "a" })).links).toEqual({ "knowledge/b.md": "b" });
    } finally {
      repo.cleanup();
    }
  });

  it("ui_page links only visible pages, and keeps the app's reads out of the agents' usage log", async () => {
    const acme = copyAcme();
    cleanups.push(acme.cleanup);
    const usage = join(acme.root, ".knowledge/usage.jsonl");
    const service = new KnowledgeService(acme.root, fixedIdentity(LOCAL_IDENTITY), () => NOW);
    const page = await service.uiPage({ id: "svc-payments" });
    expect(page.content).toContain("[restricted page]"); // its link to the ledger, hidden here
    expect(Object.values(page.links)).not.toContain("svc-ledger");
    expect(page.links).toMatchObject({ "knowledge/decisions/ADR-0001-postgres-primary-store.md": "adr-0001" });
    const { existsSync } = await import("node:fs");
    expect(existsSync(usage)).toBe(false);
    await service.read({ id: "svc-payments" });
    expect(readFileSync(usage, "utf8")).toContain('"tool":"read"');
  });

  it("ui_graph with owner_team names only that team's pages, and the links among them", async () => {
    const acme = copyAcme();
    cleanups.push(acme.cleanup);
    const service = new KnowledgeService(acme.root, fixedIdentity(LOCAL_IDENTITY), () => NOW);
    const all = await service.uiGraph();
    const team = await service.uiGraph({ owner_team: "payments" });
    expect(team.nodes.length).toBeGreaterThan(0);
    expect(team.nodes.map((n) => n.id).sort()).toEqual(all.nodes.filter((n) => n.owner_team === "payments").map((n) => n.id).sort());
    const ids = new Set(team.nodes.map((n) => n.id));
    for (const e of team.edges) expect(ids.has(e.from) && ids.has(e.to)).toBe(true);
  });

  it("ui_page names (and taints with) only the links left in what it shows", async () => {
    const acme = copyAcme();
    cleanups.push(acme.cleanup);
    // A line with a visible link (to the security policy, for a security member) and a
    // hidden page's path in text: redaction drops the whole line, the link with it.
    const f = join(acme.root, "knowledge/runbooks/rotate-tls-certs.md");
    writeFileSync(f, `${readFileSync(f, "utf8")}\nPolicy: [the secrets policy](../security/index.md) covers knowledge/services/ledger/index.md too.\n`);
    const sam: Identity = { mode: "github", login: "sam", teams: new Set(["security"]), repoAccess: true, canWrite: true };
    const service = new KnowledgeService(acme.root, fixedIdentity(sam), () => NOW);
    const page = await service.uiPage({ id: "rb-rotate-tls" });
    expect(page.content.trim().split("\n").at(-1)).toBe("[restricted page]");
    expect(Object.values(page.links)).not.toContain("pol-secrets");
    expect((service as unknown as { tainted: Set<string> }).tainted.size).toBe(0);
  });

  it("offers as owners the teams of visible pages and of CODEOWNERS, names only", async () => {
    const acme = copyAcme();
    cleanups.push(acme.cleanup);
    const caps = await new KnowledgeService(acme.root, fixedIdentity(LOCAL_IDENTITY), () => NOW).uiCapabilities();
    expect(caps.teams).toEqual(["devex", "payments", "platform", "security", "sre"]);
  });
});

describe("ui tools: taint is per session (R5)", () => {
  it("a session that saw a team page in the graph can't write it into an internal page; a fresh session can", async () => {
    const acme = acmeOnGitHub();
    cleanups.push(acme.cleanup);
    const gh = new FakeGitHub("acme/knowledge", "acme", { sam: { login: "sam", teams: ["security"], push: true } }, acme.root);
    cleanups.push(() => expect(gh.violations).toEqual([]));
    const identity = new IdentityProvider(loadConfig(acme.root), new GitHubClient("sam", { fetch: gh.fetch }));
    const { s } = await serveAt(acme.root, { identity, who: await identity.fresh() });
    const edit = { id: "rb-deploy-prod", edits: [{ old: "30 minutes", new: "45 minutes" }], reason: "soak time" };

    const a = await httpClient(s.port);
    const graph = await a.call("ui_graph");
    expect(graph.data.nodes.map((n: { id: string }) => n.id)).toContain("pol-secrets");
    const refused = await a.call("propose_edit", edit);
    expect(refused.data.error).toEqual({
      code: "forbidden",
      message: "this session read pages restricted to @acme/security; propose_edit can only target pages with the same audience (this page is `internal`)",
    });

    // ui_page taints as read does: a fresh session that only opens a team page is tainted too.
    const c = await httpClient(s.port);
    await c.call("ui_page", { id: "pol-secrets" });
    expect((await c.call("propose_edit", edit)).data.error.code).toBe("forbidden");
    // And a page that only links to a team page names it in `links`: that taints too.
    const d = await httpClient(s.port);
    const index = await d.call("ui_page", { id: "index" });
    expect(Object.values(index.data.links)).toContain("pol-secrets");
    expect((await d.call("propose_edit", edit)).data.error.code).toBe("forbidden");
    const draft = { type: "runbook", title: "Rotate the HSM", owner_team: "platform", body: "# Rotate the HSM\n", reason: "notes" };
    const refusedDraft = await a.call("draft_page", draft);
    expect(refusedDraft.data.error).toEqual({
      code: "forbidden",
      message: "this session read pages restricted to @acme/security; draft_page can only create pages with the same audience (this one would be `internal`)",
    });

    const b = await httpClient(s.port);
    const ok = await b.call("propose_edit", edit);
    expect(ok.isError).toBe(false);
    expect(ok.data.pr_url).toMatch(/\/pull\/1$/);
    const drafted = await b.call("draft_page", draft);
    expect(drafted.isError).toBe(false);
    expect(drafted.data.pr_url).toMatch(/\/pull\/2$/);
  });
});

/** The responses of every ui tool, for one identity, on the repo at `root`. */
async function uiResponses(root: string, who: Identity) {
  const service = new KnowledgeService(root, fixedIdentity(who), () => NOW);
  return {
    capabilities: await service.uiCapabilities(),
    overview: await service.uiOverview(),
    graph: await service.uiGraph(),
    teamGraph: await service.uiGraph({ owner_team: "payments" }),
    page: await service.uiPage({ id: "svc-payments" }),
    index: await service.uiPage({ id: "index" }),
  };
}

describe("ui tools: hidden pages don't show, and don't change what is shown (R6)", () => {
  const SECURITY: Identity = { mode: "github", login: "sam", teams: new Set(["security"]), repoAccess: true, canWrite: true };

  // Each change touches only pages the identity can't see.
  const changes: [string, Identity, (root: string) => void][] = [
    ["a hidden page is added", LOCAL_IDENTITY, (r) => writeFileSync(join(r, "knowledge/security/new-secret.md"), readFileSync(join(r, "knowledge/security/rotate-db-credentials.md"), "utf8").replace("id: rb-rotate-db-creds", "id: rb-new-secret").replace(/title: .*/, "title: Brand new secret runbook"))],
    ["a hidden page is removed", LOCAL_IDENTITY, (r) => rmSync(join(r, "knowledge/security/rotate-db-credentials.md"))],
    ["a hidden page is renamed (title and id)", LOCAL_IDENTITY, (r) => {
      const f = join(r, "knowledge/services/ledger/index.md");
      writeFileSync(f, readFileSync(f, "utf8").replace("id: svc-ledger", "id: svc-ledger-two").replace(/title: .*/, "title: Ledger, renamed"));
    }],
    ["a hidden page is moved", LOCAL_IDENTITY, (r) => renameSync(join(r, "knowledge/security/rotate-db-credentials.md"), join(r, "knowledge/security/rotate-db-credentials-v2.md"))],
    ["a page hidden from a team member is renamed", SECURITY, (r) => {
      const f = join(r, "knowledge/services/ledger/index.md");
      writeFileSync(f, readFileSync(f, "utf8").replace("id: svc-ledger", "id: svc-ledger-two").replace(/title: .*/, "title: Ledger, renamed"));
    }],
  ];

  it.each(changes)("when %s, every ui response stays the same", async (_name, who, change) => {
    const acme = copyAcme();
    cleanups.push(acme.cleanup);
    const before = await uiResponses(acme.root, who);
    const copy = mkdtempSync(join(tmpdir(), "docsworth-ni-"));
    cleanups.push(() => rmSync(copy, { recursive: true, force: true }));
    cpSync(acme.root, copy, { recursive: true });
    change(copy);
    expect(await uiResponses(copy, who)).toEqual(before);
  });

  it.each([
    ["local", LOCAL_IDENTITY],
    ["security", SECURITY],
  ] as const)("never names a page hidden from %s, and flags restricted links exactly as read shows them", async (_n, who) => {
    const acme = copyAcme();
    cleanups.push(acme.cleanup);
    const repo = loadRepo(acme.root);
    const hidden = repo.pages.filter((p) => p.acl !== "internal" && !who.teams.has(p.acl));
    expect(hidden.length).toBeGreaterThan(0);
    const text = JSON.stringify(await uiResponses(acme.root, who));
    for (const p of hidden) for (const needle of [p.id, p.title, p.path]) expect(text, `${p.id}: ${needle}`).not.toContain(needle);
    const service = new KnowledgeService(acme.root, fixedIdentity(who), () => NOW);
    for (const n of (await service.uiGraph()).nodes) {
      // With include_stale: the graph covers every visible page, and only the full text shows each placeholder.
      const read = await service.read({ id: n.id, include_stale: true });
      expect(n.has_restricted_links, n.id).toBe(read.content!.includes("[restricted page]"));
    }
  });

  it("draws edges only between visible pages", async () => {
    const acme = copyAcme();
    cleanups.push(acme.cleanup);
    const { nodes, edges } = await uiResponses(acme.root, LOCAL_IDENTITY).then((r) => r.graph);
    const ids = new Set(nodes.map((n) => n.id));
    expect(edges.length).toBeGreaterThan(0);
    for (const e of edges) expect(ids.has(e.from) && ids.has(e.to), `${e.from} → ${e.to}`).toBe(true);
    expect(edges).toContainEqual({ from: "rb-deploy-prod", to: "adr-0002" });
  });
});

describe("ui_overview: its counts agree with its own stale list", () => {
  it("counts a deprecated page as neither past review nor due soon, as coverage and stale don't", async () => {
    const acme = copyAcme();
    cleanups.push(acme.cleanup);
    // The page this is about: deprecated, visible in local mode, and long past its review date.
    const legacy = loadRepo(acme.root).byId.get("rb-deploy-legacy")!;
    expect(legacy).toMatchObject({ status: "deprecated", acl: "internal", owner_team: "platform" });
    expect(computeSla(legacy.last_verified, legacy.review_every, NOW, 0).state).toBe("overdue");

    const o = await new KnowledgeService(acme.root, fixedIdentity(LOCAL_IDENTITY), () => NOW).uiOverview();
    const overdue = o.stale.filter((e) => e.reason === "overdue");
    expect(overdue.map((e) => e.id)).not.toContain("rb-deploy-legacy");
    expect(o.totals.overdue).toBe(overdue.length);
    for (const t of o.teams) expect(t.overdue, t.team).toBe(overdue.filter((e) => e.owner_team === t.team).length);
    expect(o.teams.find((t) => t.team === "platform")).toMatchObject({ pages: 11, overdue: 1 });
    expect(o.due_soon.map((s) => s.id)).not.toContain("rb-deploy-legacy");
    expect(o.totals).toMatchObject({ pages: 21, deprecated: 1 }); // still a page, just not one to review
  });

  it("leaves a deprecated page that's due soon out of the due-soon count, total and list, at any list_limit", async () => {
    const acme = copyAcme();
    cleanups.push(acme.cleanup);
    const file = join(acme.root, "knowledge/runbooks/deploy-legacy.md");
    writeFileSync(file, readFileSync(file, "utf8").replace("last_verified: 2025-03-01", "last_verified: 2026-08-10"));
    const legacy = loadRepo(acme.root).byId.get("rb-deploy-legacy")!;
    expect(legacy.status).toBe("deprecated");
    expect(computeSla(legacy.last_verified, legacy.review_every, NOW, 14).state).toBe("due_soon"); // due 2026-11-08

    const service = new KnowledgeService(acme.root, fixedIdentity(LOCAL_IDENTITY), () => NOW);
    for (const args of [{}, { list_limit: 1 }]) {
      const o = await service.uiOverview(args);
      expect(o.due_soon.map((s) => s.id), JSON.stringify(args)).not.toContain("rb-deploy-legacy");
      expect(o.totals.due_soon).toBe(2); // rb-payments-refund-failures and rb-rotate-tls
      expect(o.due_soon_total).toBe(o.totals.due_soon);
      expect(o.teams.find((t) => t.team === "platform")).toMatchObject({ due_soon: 1 });
    }
  });
});

describe("ui tools: audit (R7)", () => {
  /** What an event says about the call, without its transport-specific fields. */
  const semantic = (e: AuditEvent) => ({ kind: e.kind, actor: e.actor, tool: e.tool, args: e.args, outcome: e.outcome, code: e.code, returned: e.returned, excluded: e.excluded, snapshot: e.snapshot });
  const calls: [string, Record<string, unknown>][] = [
    ["search", { query: "deploy to production", limit: 3 }],
    ["read", { id: "rb-deploy-prod" }],
    ["read", { id: "rb-rotate-db-creds" }],
    ["list", { path: "runbooks" }],
    ["stale", {}],
  ];

  it("records the same events over HTTP as over stdio for the same calls", async () => {
    const acme = copyAcme();
    cleanups.push(acme.cleanup);

    const stdioSink = new MemorySink();
    const audit = new AuditLog([stdioSink], { session: "stdio", server: { version: "test", repo: null, commit: null } }, () => NOW, () => {});
    const service = new KnowledgeService(acme.root, fixedIdentity(LOCAL_IDENTITY), () => NOW);
    const [c, sv] = InMemoryTransport.createLinkedPair();
    await createMcpServer(service).connect(auditTransport(sv, audit, async () => LOCAL_IDENTITY, { includeQueries: false, log: () => {}, known: () => service.knownValues(), snapshot: () => service.snapshot() }));
    const stdio = new Client({ name: "docsworth-web", version: "0.0.1" });
    await stdio.connect(c);
    cleanups.push(() => stdio.close());
    for (const [name, args] of calls) await stdio.callTool({ name, arguments: args });

    const { s, sink } = await serveAt(acme.root, { identity: fixedIdentity(LOCAL_IDENTITY), who: LOCAL_IDENTITY });
    const http = await httpClient(s.port);
    for (const [name, args] of calls) await http.call(name, args);

    expect(sink.events.map(semantic)).toEqual(stdioSink.events.map(semantic));
    expect(sink.events.length).toBe(calls.length);
    // Transport-specific: each log names its own session, and the client as it introduced itself.
    expect(new Set(sink.events.map((e) => e.session))).toEqual(new Set(["serve-run"]));
    for (const e of sink.events) expect(e.client).toEqual({ name: "docsworth-web", version: "0.0.1" });
  });

  it("audits ui calls with the page ids they returned, and answers none when a required sink fails", async () => {
    const acme = copyAcme();
    cleanups.push(acme.cleanup);
    const { s, sink } = await serveAt(acme.root, { identity: fixedIdentity(LOCAL_IDENTITY), who: LOCAL_IDENTITY });
    const { call } = await httpClient(s.port);
    const graph = await call("ui_graph");
    const event = sink.events.find((e) => e.tool === "ui_graph");
    expect(event).toMatchObject({ kind: "tool_call", outcome: "ok" });
    expect(event?.returned?.sort()).toEqual(graph.data.nodes.map((n: { id: string }) => n.id).sort());

    sink.fail = true;
    const denied = await call("ui_graph");
    expect(denied.isError).toBe(true);
    expect(denied.data.error.code).toBe("unavailable");
    expect(denied.data.nodes).toBeUndefined();
  });
});
