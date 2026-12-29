import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { afterEach, describe, expect, it } from "vitest";
import type { Identity } from "../src/core/acl.js";
import { type AuditEvent, AuditLog, type AuditSink } from "../src/core/audit-log.js";
import { loadConfig } from "../src/core/config.js";
import { GitHubClient } from "../src/core/github.js";
import { IdentityProvider, LOCAL_IDENTITY } from "../src/core/identity.js";
import { type ServeOptions, startServer } from "../src/core/serve/server.js";
import { KnowledgeService, RepoLoader } from "../src/core/service.js";
import { FakeGitHub } from "./fake-github.js";
import { acmeOnGitHub, copyAcme, fixedIdentity, INDEX, makeRepo, NOW, page } from "./helpers.js";

// `ui_search`: people's search, on `docsworth serve`'s HTTP sessions only. The same ACL, gate and
// taint as the agents' `search`; prefix, typo and phrase matching only here (the engine's own
// tests: test/search-people.test.ts).

const TOKEN = "s".repeat(43);

class MemorySink implements AuditSink {
  readonly name = "memory";
  readonly events: AuditEvent[] = [];
  readonly required = true;
  async write(e: AuditEvent): Promise<void> {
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

/** A service over `root` whose index keeps positions, as serve's does. */
const service = (root: string, who: Identity = LOCAL_IDENTITY) => new KnowledgeService(root, fixedIdentity(who), () => NOW, new RepoLoader(root, { positions: true }));
type Search = Awaited<ReturnType<KnowledgeService["uiSearch"]>>;

describe("ui_search: the policy and the surface", () => {
  it("answers to `search`: a policy that refuses search refuses it, in its own words", async () => {
    const acme = copyAcme();
    cleanups.push(acme.cleanup);
    const cfg = join(acme.root, ".knowledge/config.yaml");
    writeFileSync(cfg, `${readFileSync(cfg, "utf8")}\npolicy:\n  tools:\n    search: { teams: [] }\n`);
    const err = await service(acme.root)
      .uiSearch({ query: "deploy" })
      .catch((e: unknown) => e as { code: string; message: string });
    expect(err).toMatchObject({ code: "forbidden", message: "policy disables `search` (which `ui_search` answers to) for everyone" });

    const { s } = await serveAt(acme.root, { identity: fixedIdentity(LOCAL_IDENTITY), who: LOCAL_IDENTITY });
    const { client } = await httpClient(s.port);
    expect((await client.listTools()).tools.map((t) => t.name)).not.toContain("ui_search");
  });

  it("refuses an empty query as search does", async () => {
    const acme = copyAcme();
    cleanups.push(acme.cleanup);
    await expect(service(acme.root).uiSearch({ query: "  " })).rejects.toMatchObject({ code: "invalid", message: "query is empty" });
  });
});

describe("ui_search: hidden pages", () => {
  // A team page holding words no visible page holds: as a word, a word's start, a word with a
  // typo, and a phrase.
  const files = {
    ...INDEX,
    "knowledge/ops.md": page({ id: "ops", title: "Ops notes" }, "# Ops notes\n\nOn-call notes for the platform team.\n"),
    "knowledge/deploy.md": page({ id: "deploy", title: "Deploy guide" }, "# Deploy guide\n\nHow to deploy the web tier.\n"),
    "knowledge/vault.md": page({ id: "vault", title: "Quokkaflux vault", acl: "security", owner_team: "security" }, "# Quokkaflux vault\n\nThe amber lantern procedure for quokkaflux keys.\n"),
  };

  it("a query only a hidden page matches answers exactly as one nothing matches", async () => {
    const repo = makeRepo(files, { codeowners: "/knowledge/ @acme/platform\n/knowledge/vault.md @acme/security\n" });
    cleanups.push(repo.cleanup);
    const s = service(repo.root);
    const pairs: [string, string][] = [
      ["quokkaflux ", "zzyzxwv "],
      ["quokk", "zzyzx"],
      ["quokkaflix ", "zzyzxwvut "],
      ['"amber lantern"', '"zzyzx wvut"'],
      ["vault quokkaflux deploy ", "nosuchword zzyzx deploy "],
    ];
    for (const [hidden, nothing] of pairs)
      expect(await s.uiSearch({ query: hidden }), hidden).toEqual(await s.uiSearch({ query: nothing }));
    // A word a visible page shows but doesn't hold as written (an entity: `M&uuml;ller` reads
    // "Müller"), held only by a hidden page: marked no more than a word nobody wrote.
    const shown = makeRepo(
      {
        ...INDEX,
        "knowledge/team.md": page({ id: "team", title: "Deploy team" }, "# Deploy team\n\nAsk M&uuml;ller before a deploy.\n"),
        "knowledge/hr.md": page({ id: "hr", title: "HR notes", acl: "security", owner_team: "security" }, "# HR notes\n\nm\u00fcller is on leave.\n"),
      },
      { codeowners: "/knowledge/ @acme/platform\n/knowledge/hr.md @acme/security\n" },
    );
    cleanups.push(shown.cleanup);
    const s2 = service(shown.root);
    expect(await s2.uiSearch({ query: "m\u00fcller deploy " })).toEqual(await s2.uiSearch({ query: "zzyzxwv deploy " }));
    // A team filter naming a team whose pages are all hidden reads as one naming no team.
    expect(await s.uiSearch({ query: "procedure", owner_team: "security" })).toEqual(await s.uiSearch({ query: "procedure", owner_team: "nosuchteam" }));
    // The team itself finds its page every way.
    const team = service(repo.root, { ...LOCAL_IDENTITY, teams: new Set(["security"]) });
    for (const q of ["quokkaflux ", "quokk", "quokkaflix ", '"amber lantern"']) expect((await team.uiSearch({ query: q })).results.map((r) => r.id), q).toEqual(["vault"]);
  });
});

describe("ui_search: what it returns", () => {
  it("pages through every row exactly once, with what the gate left out on the first page only", async () => {
    const acme = copyAcme();
    cleanups.push(acme.cleanup);
    const s = service(acme.root);
    const first = await s.uiSearch({ query: "deploy", limit: 2 });
    expect(first.excluded.map((x) => x.id)).toContain("rb-deploy-legacy");
    const seen: string[] = first.results.map((r) => r.id);
    let next: number | undefined = first.next_offset;
    while (next !== undefined) {
      const page: Search = await s.uiSearch({ query: "deploy", limit: 2, offset: next });
      expect(page.excluded).toEqual([]);
      expect(page.total).toBe(first.total);
      seen.push(...page.results.map((r) => r.id));
      next = page.next_offset;
    }
    expect(seen.length).toBe(first.total);
    expect(new Set(seen).size).toBe(seen.length);
    expect(seen).not.toContain("rb-deploy-legacy");
    // With include_stale the gated pages are rows, labelled.
    const all = await s.uiSearch({ query: "deploy", include_stale: true, limit: 100 });
    expect(all.total).toBeGreaterThan(first.total);
    expect(all.results.find((r) => r.id === "rb-deploy-legacy")).toMatchObject({ gate: "status is deprecated" });
    expect(all).not.toHaveProperty("next_offset");
  });

  it("says when the policy denies include_stale, and holds gated pages back anyway", async () => {
    const acme = copyAcme();
    cleanups.push(acme.cleanup);
    const cfg = join(acme.root, ".knowledge/config.yaml");
    writeFileSync(cfg, `${readFileSync(cfg, "utf8")}\npolicy:\n  include_stale: denied\n`);
    const r = await service(acme.root).uiSearch({ query: "deploy", include_stale: true });
    expect(r.stale_denied).toBe(true);
    expect(r.results.map((x) => x.id)).not.toContain("rb-deploy-legacy");
    expect(r.excluded.map((x) => x.id)).toContain("rb-deploy-legacy");
  });

  it("finds a phrase as the page shows it, across a link", async () => {
    const acme = copyAcme();
    cleanups.push(acme.cleanup);
    expect((await service(acme.root).uiSearch({ query: '"refund failures runbook relies"' })).results.map((r) => r.id)).toEqual(["adr-0003"]);
  });

  it("completes, corrects and quotes, which the agents' search doesn't", async () => {
    const acme = copyAcme();
    cleanups.push(acme.cleanup);
    const s = service(acme.root);
    expect((await s.uiSearch({ query: "rollb" })).results.map((r) => r.id)).toContain("rb-rollback-deploy");
    expect((await s.search({ query: "rollb" })).results).toEqual([]);
    expect((await s.uiSearch({ query: "kuberntes " })).results.length).toBeGreaterThan(0);
    expect((await s.search({ query: "kuberntes " })).results).toEqual([]);
  });

  it("marks the matched words of the title and snippet as ranges over the text shown, and has no score", async () => {
    const acme = copyAcme();
    cleanups.push(acme.cleanup);
    // `back` is the last word, so it completes too (`backend`, `backup`); `previous` is only in the body.
    const r = await service(acme.root).uiSearch({ query: "roll previous back" });
    const hit = r.results.find((x) => x.id === "rb-rollback-deploy")!;
    expect(hit.title).toBe("Roll back a deploy");
    expect(hit.marks.title.map(([a, b]) => hit.title.slice(a, b))).toEqual(["Roll", "back"]);
    expect(hit.marks.snippet.map(([a, b]) => hit.snippet.slice(a, b))).toContain("previous");
    for (const [a, b] of hit.marks.snippet) expect(hit.snippet.slice(a, b).toLowerCase()).toMatch(/^(roll|back|previous)/);
    expect(hit).not.toHaveProperty("score");
  });

  it("marks what the last word could become only in a result that doesn't show it, and finds the section by the same words", async () => {
    const repo = makeRepo({
      ...INDEX,
      "knowledge/a.md": page({ id: "both", title: "Release" }, "# Release\n\n## Backlog\n\nThe backend, the backlog and the backends.\n\n## Undo\n\nRoll it back.\n"),
      "knowledge/b.md": page({ id: "only", title: "Services" }, "# Services\n\nRoll the backend.\n"),
      "knowledge/c.md": page({ id: "titled", title: "Back office" }, `# Back office\n\nRoll the backend.\n\n${"Words. ".repeat(60)}\n\n## Services\n\nRestart the backend, then the other backend.\n`),
      "knowledge/old.md": page({ id: "old", title: "Backend, and back", last_verified: "2020-01-01" }, "# Backend, and back\n\nRoll.\n"),
    });
    cleanups.push(repo.cleanup);
    const r = await service(repo.root).uiSearch({ query: "roll back" });
    const shown = (id: string) => {
      const hit = r.results.find((x) => x.id === id)!;
      return { section: hit.section, marked: hit.marks.snippet.map(([a, b]) => hit.snippet.slice(a, b)) };
    };
    expect(shown("both")).toEqual({ section: ["Undo"], marked: ["Roll", "back"] });
    expect(shown("only").marked).toEqual(["Roll", "backend"]);
    // Shown in the title is shown.
    expect(shown("titled").marked).toEqual(["Roll"]);
    // It was still found where it says "backend", when nothing else says where.
    const back = (await service(repo.root).uiSearch({ query: "office back" })).results.find((x) => x.id === "titled")!;
    expect(back).toMatchObject({ section: ["Services"], marks: { snippet: [] } });
    expect(back.snippet).toContain("Restart the backend");
    const old = r.excluded.find((x) => x.id === "old")!;
    expect(old.marks.title.map(([a, b]) => old.title.slice(a, b))).toEqual(["back"]);
  });

  it("links a heading among a page's first hundred, and not one past them", async () => {
    const body = Array.from({ length: 120 }, (_, i) => `## Part ${i}\n\nText ${i === 5 ? "early" : i === 110 ? "late" : "plain"}word.\n`).join("\n");
    const repo = makeRepo({ ...INDEX, "knowledge/long.md": page({ id: "long", title: "Long" }, `# Long\n\n${body}`) });
    cleanups.push(repo.cleanup);
    const s = service(repo.root);
    expect((await s.uiSearch({ query: "earlyword " })).results[0]).toMatchObject({ section: ["Part 5"] });
    expect((await s.uiSearch({ query: "lateword " })).results[0]).not.toHaveProperty("heading");
  });

  it("names the headings up to the section it matched in, and cuts the snippet from that section", async () => {
    const repo = makeRepo({
      ...INDEX,
      "knowledge/rb.md": page(
        { id: "rb", title: "Release runbook" },
        "# Release runbook\n\nGeneral notes.\n\n## Steps\n\nTag and ship.\n\n## Rollback\n\nRevert the canary first.\n\n### Steps\n\nRevert the quokka canary, then page the owner.\n",
      ),
    });
    cleanups.push(repo.cleanup);
    const r = await service(repo.root).uiSearch({ query: "quokka canary" });
    expect(r.results[0]).toMatchObject({ id: "rb", heading: ["Release runbook", "Steps", "Rollback", "Steps"], section: ["Rollback", "Steps"] });
    expect(r.results[0]!.snippet).toMatch(/^Steps Revert the quokka canary/);
    // A match only in the title names no heading.
    const title = await service(repo.root).uiSearch({ query: "release " });
    expect(title.results[0]).not.toHaveProperty("heading");
  });

  it("with nothing to show, says how many pages would match with drafts let in, without the filters, or both", async () => {
    const repo = makeRepo({
      ...INDEX,
      "knowledge/a.md": page({ id: "a", title: "A" }, "The quokka procedure.\n"),
      "knowledge/b.md": page({ id: "b", title: "B", type: "policy", status: "draft" }, "The quokka procedure, and the numbat one.\n"),
      "knowledge/c.md": page({ id: "c", title: "C", acl: "security" }, "The quokka procedure, the numbat one and the bilby one.\n"),
      "knowledge/ops/d.md": page({ id: "d", title: "D" }, "Nothing of it.\n"),
    });
    cleanups.push(repo.cleanup);
    const s = service(repo.root);
    const left = async (args: Parameters<KnowledgeService["uiSearch"]>[0], who = s) => {
      const r = await who.uiSearch(args);
      expect(r.total).toBe(0);
      return r.left_out;
    };
    expect(await left({ query: "numbat" })).toEqual({ stale: 1 });
    expect(await left({ query: "quokka", folder: "ops" })).toEqual({ filters: 1 });
    expect(await left({ query: "quokka", folder: "ops", include_stale: true })).toEqual({ filters: 2 });
    expect(await left({ query: "quokka", type: "policy" })).toEqual({ stale: 1, filters: 1 });
    expect(await left({ query: "numbat", folder: "ops" })).toEqual({ both: 1 });
    // Not both, where one of the two is enough.
    expect(await left({ query: "numbat", type: "policy" })).toEqual({ stale: 1 });
    // A page they can't see isn't counted; one who can is told of it, and marked with nothing: a count names no page.
    for (const args of [{ query: "bilby" }, { query: "bilby", folder: "ops" }, { query: "wombat" }]) expect(await left(args)).toEqual({});
    const sam = service(repo.root, { ...LOCAL_IDENTITY, teams: new Set(["security"]) });
    expect(await left({ query: "bilby", folder: "ops" }, sam)).toEqual({ filters: 1 });
    expect([...(sam as unknown as { tainted: Set<string> }).tainted]).toEqual([]);
    // Only where nothing matched, and on the first page alone.
    expect(await s.uiSearch({ query: "quokka" })).not.toHaveProperty("left_out");
    expect(await s.uiSearch({ query: "quokka", folder: "ops", offset: 5 })).not.toHaveProperty("left_out");
  });

  it("doesn't count drafts where the policy keeps them out of search", async () => {
    const repo = makeRepo({ ...INDEX, "knowledge/b.md": page({ id: "b", title: "B", status: "draft" }, "The numbat procedure.\n") }, { config: "format: 1\nknowledge_root: knowledge\ngithub:\n  org: acme\npolicy:\n  include_stale: denied\n" });
    cleanups.push(repo.cleanup);
    for (const folder of [undefined, "ops"]) {
      const r = await service(repo.root).uiSearch({ query: "numbat", folder });
      expect(r).toMatchObject({ total: 0, stale_denied: true });
      expect(r.left_out).toEqual({});
    }
  });

  it("keeps the app's searches out of the agents' usage log", async () => {
    const acme = copyAcme();
    cleanups.push(acme.cleanup);
    const s = service(acme.root);
    expect((await s.uiSearch({ query: "deploy" })).results.length).toBeGreaterThan(0);
    expect(existsSync(join(acme.root, ".knowledge/usage.jsonl"))).toBe(false);
  });
});

describe("ui_search over serve: taint and the audit log", () => {
  it("taints the session with the team pages it returned, as search does", async () => {
    const acme = acmeOnGitHub();
    cleanups.push(acme.cleanup);
    const gh = new FakeGitHub("acme/knowledge", "acme", { sam: { login: "sam", teams: ["security"], push: true } }, acme.root);
    cleanups.push(() => expect(gh.violations).toEqual([]));
    const identity = new IdentityProvider(loadConfig(acme.root), new GitHubClient("sam", { fetch: gh.fetch }));
    const { s } = await serveAt(acme.root, { identity, who: await identity.fresh() });
    const edit = { id: "rb-deploy-prod", edits: [{ old: "30 minutes", new: "45 minutes" }], reason: "soak time" };

    const a = await httpClient(s.port);
    const found = await a.call("ui_search", { query: "secrets handling" });
    expect(found.data.results.map((r: { id: string }) => r.id)).toContain("pol-secrets");
    expect((await a.call("propose_edit", edit)).data.error).toEqual({
      code: "forbidden",
      message: "this session read pages restricted to @acme/security; propose_edit can only target pages with the same audience (this page is `internal`)",
    });
    // Quick open lists every visible page, by `list` once per type: that taints as reading them.
    const q = await httpClient(s.port);
    for (const type of ["runbook", "guide", "service", "policy", "adr"]) expect((await q.call("list", { type })).isError).toBe(false);
    expect((await q.call("propose_edit", edit)).data.error.code).toBe("forbidden");
    // A session whose searches returned only internal pages isn't tainted.
    const b = await httpClient(s.port);
    const internal = await b.call("ui_search", { query: "deploy production jenkins", owner_team: "platform" });
    expect(internal.data.results.length).toBeGreaterThan(0);
    expect((await b.call("propose_edit", edit)).data.pr_url).toMatch(/\/pull\/\d+$/);
  });

  it("records its filters and the ids it returned, never its query, even with include_queries", async () => {
    const acme = copyAcme();
    cleanups.push(acme.cleanup);
    const { s, sink } = await serveAt(acme.root, { identity: fixedIdentity(LOCAL_IDENTITY), who: LOCAL_IDENTITY, includeQueries: true });
    const { call } = await httpClient(s.port);
    const r = await call("ui_search", { query: "deploy sk-live-secretish", type: "runbook", limit: 3, offset: 1 });
    expect(r.isError).toBe(false);
    await call("search", { query: "deploy agent query" });
    const ui = sink.events.find((e) => e.kind === "tool_call" && e.tool === "ui_search")!;
    expect(ui.args).toEqual({ type: "runbook", limit: 3, offset: 1 });
    expect(ui.returned).toEqual(r.data.results.map((x: { id: string }) => x.id));
    expect(JSON.stringify(sink.events)).not.toContain("sk-live-secretish");
    // The agents' search still records its query when the operator opted in.
    expect(sink.events.find((e) => e.kind === "tool_call" && e.tool === "search")!.args).toMatchObject({ query: "deploy agent query" });
  });
});
