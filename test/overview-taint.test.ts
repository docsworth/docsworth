import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { afterEach, describe, expect, it } from "vitest";
import { stringify } from "yaml";
import { canSee, type Identity } from "../src/core/acl.js";
import { splitFrontmatter } from "../src/core/frontmatter.js";
import { pageStatus } from "../src/core/gate.js";
import { LOCAL_IDENTITY } from "../src/core/identity.js";
import { loadRepo, type Page } from "../src/core/repo.js";
import { startServer } from "../src/core/serve/server.js";
import { KnowledgeService, RepoLoader } from "../src/core/service.js";
import { listStale } from "../src/core/stale.js";
import { FUZZ_IDENTITIES, fuzzRepo } from "./acl-fuzz-fixture.js";
import { body, leaks, rng } from "./acl-oracle.js";
import { copyAcme, fixedIdentity, NOW } from "./helpers.js";

// Opening the overview must never stop a save: by itself it lists only pages for everyone, whose titles
// name no team's page, and counts the rest, in "Due soon" and "Stale" as in its other lists. A list's
// "Show them" (`due_all`, `stale_all`) taints the tab with what it then returns.

const cleanups: (() => void)[] = [];
afterEach(() => cleanups.splice(0).forEach((c) => c()));

/** A tab of the web app: its own session on a real server of `root`. */
async function tab(root: string, who: Identity) {
  const token = "t".repeat(43);
  const s = await startServer({ root, identity: fixedIdentity(who), who, audit: null, includeQueries: false, now: () => NOW, port: 0, token, extensions: new Set(), webRoot: null, log: () => {} });
  cleanups.push(() => void s.close());
  const c = new Client({ name: "docsworth-web", version: "0" });
  await c.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${s.port}/mcp`), { requestInit: { headers: { authorization: `Bearer ${token}` } } }));
  cleanups.push(() => void c.close());
  return async (name: string, args: Record<string, unknown> = {}) => {
    const r = await c.callTool({ name, arguments: args });
    if (r.isError) throw new Error(JSON.stringify(r.content));
    return r.structuredContent as Record<string, unknown>;
  };
}
const ids = (xs: unknown) => (xs as { id: string }[]).map((x) => x.id);

describe("a tab that opened the overview", () => {
  // Payments' own ledger page is past its review date on 2026-11-02, and only payments can see it.
  const luke: Identity = { ...LOCAL_IDENTITY, login: "luke", teams: new Set(["platform", "payments"]), canWrite: true };

  it("can still save a page everyone reads, with a team's page overdue, and is told there is one", async () => {
    const acme = copyAcme();
    cleanups.push(acme.cleanup);
    const call = await tab(acme.root, luke);
    const o = await call("ui_overview", { list_limit: 20 });
    expect(await call("ui_page", { id: "rb-deploy-prod" })).not.toHaveProperty("blocked_by");
    expect(ids(o.stale)).toContain("rb-scale-cluster");
    expect(ids(o.stale)).not.toContain("svc-ledger");
    expect(o).toMatchObject({ stale_others: 1, due_soon_others: 0 });
    // The tiles count it all the same.
    expect((o.totals as { overdue: number }).overdue).toBe(3);
    expect(await call("propose_edit", { id: "rb-deploy-prod", edits: [{ old: "30 minutes", new: "31 minutes" }], reason: "r" })).toMatchObject({ applied: true });

    const all = await call("ui_overview", { list_limit: 20, stale_all: true });
    expect(ids(all.stale)).toContain("svc-ledger");
    expect(all.stale_others).toBe(0);
    expect(await call("ui_page", { id: "rb-deploy-prod" })).toMatchObject({ blocked_by: ["payments"] });
  });

  it("isn't told of an overdue page its reader can't see", async () => {
    const acme = copyAcme();
    cleanups.push(acme.cleanup);
    const o = await (await tab(acme.root, { ...luke, teams: new Set(["platform"]) }))("ui_overview", { stale_all: true, due_all: true });
    expect(o).toMatchObject({ stale_others: 0, due_soon_others: 0, totals: { overdue: 2 } });
    expect(JSON.stringify(o)).not.toContain("svc-ledger");
  });

  it("the same for one due for review soon", async () => {
    const acme = copyAcme();
    cleanups.push(acme.cleanup);
    const ledger = join(acme.root, "knowledge/services/ledger/index.md");
    writeFileSync(ledger, readFileSync(ledger, "utf8").replace("last_verified: 2026-06-01", "last_verified: 2026-08-10")); // due 2026-11-08
    const call = await tab(acme.root, luke);
    const o = await call("ui_overview");
    expect(ids(o.due_soon)).not.toContain("svc-ledger");
    expect(o).toMatchObject({ stale_others: 0, due_soon_others: 1, due_soon_total: ids(o.due_soon).length });
    expect(await call("ui_page", { id: "rb-deploy-prod" })).not.toHaveProperty("blocked_by");
    const all = await call("ui_overview", { due_all: true });
    expect(ids(all.due_soon)).toContain("svc-ledger");
    expect(all).toMatchObject({ due_soon_others: 0, due_soon_total: ids(all.due_soon).length });
    expect(await call("ui_page", { id: "rb-deploy-prod" })).toMatchObject({ blocked_by: ["payments"] });
  });
});

describe("the overview over generated pages", () => {
  const taintOf = (s: KnowledgeService) => [...(s as unknown as { tainted: Set<string> }).tainted].sort();
  const SEEDS = [1, 2, 3, 4];

  it("taints nothing by itself, says how many it left out, and taints with what it's asked for", async () => {
    const met = { listed: 0, left: 0, tainted: 0, titled: 0 };
    for (const seed of SEEDS) {
      const { repo: made, cleanup } = fuzzRepo();
      cleanups.push(cleanup);
      const r = rng(seed);
      const targets = made.pages.map((p) => p.path);
      for (const p of made.pages) {
        const file = join(made.root, p.path);
        const fm = splitFrontmatter(readFileSync(file, "utf8")).data as Record<string, unknown>;
        // Reviewed anywhere from long ago to today, so past its date, near it, or neither; and some titles name a page.
        fm.last_verified = new Date(Date.UTC(2026, 10, 2 - Math.floor(r() * 180))).toISOString().slice(0, 10);
        fm.review_every = "90d";
        fm.status = r() < 0.15 ? "draft" : r() < 0.1 ? "deprecated" : "canonical";
        if (r() < 0.7) fm.title = `About ${body(r, p.path, targets, made.config.knowledge_root, 1).replace(/\s+/g, " ").trim().slice(0, 180)}`;
        writeFileSync(file, `---\n${stringify(fm)}---\n# Body\n`);
      }
      const repo = loadRepo(made.root);
      const byId = new Map(repo.pages.map((p) => [p.id, p]));
      const loader = new RepoLoader(made.root, { now: () => NOW });
      cleanups.push(() => loader.close());
      for (const who of FUZZ_IDENTITIES) {
        const service = (as = who) => {
          const s = new KnowledgeService(made.root, fixedIdentity(as), () => NOW, loader);
          cleanups.push(() => s.close());
          return s;
        };
        // What there is to list, found apart from the overview.
        const visible = repo.pages.filter((p) => canSee(p, who));
        const near = visible.filter((p) => p.status !== "deprecated" && pageStatus(p, repo, NOW).sla.state === "due_soon");
        const past = listStale(visible, repo, NOW).map((e) => byId.get(e.id)!);
        /** What naming `pages` in a list taints with. */
        const naming = async (pages: readonly Page[]) => {
          const s = service();
          for (let i = 0; i < pages.length; i += 50) await s.uiTitles({ ids: pages.slice(i, i + 50).map((p) => p.id) });
          return taintOf(s);
        };
        const at = `seed ${seed}, ${who.login ?? "nobody"}`;

        const own = service();
        const o = await own.uiOverview();
        expect(taintOf(own), at).toEqual([]);
        for (const p of [...o.due_soon, ...o.stale]) {
          expect(byId.get(p.id)!.acl, at).toBe("internal");
          expect(leaks(p.title, p.path, repo, who), p.title).toEqual([]);
        }
        expect(await naming([...o.due_soon, ...o.stale].map((p) => byId.get(p.id)!)), at).toEqual([]);
        // Nothing is left out without being counted, nor counted that it could have listed.
        const quiet = async (p: Page) => p.acl === "internal" && (await naming([p])).length === 0;
        const rest = async (pages: readonly Page[]) => (await Promise.all(pages.map(quiet))).filter((q) => !q).length;
        expect([o.due_soon.length, o.due_soon_total, o.due_soon_others], at).toEqual([near.length - (await rest(near)), near.length - (await rest(near)), await rest(near)]);
        expect([o.stale.length, o.stale_total, o.stale_others], at).toEqual([past.length - (await rest(past)), past.length - (await rest(past)), await rest(past)]);
        expect(o.totals.due_soon, at).toBe(near.length);

        for (const [args, pages, others] of [
          [{ due_all: true }, near, { due_soon_others: 0, stale_others: o.stale_others }],
          [{ stale_all: true }, past, { due_soon_others: o.due_soon_others, stale_others: 0 }],
        ] as const) {
          const asked = service();
          const a = await asked.uiOverview(args);
          expect(a, at).toMatchObject(others);
          expect(("due_all" in args ? a.due_soon : a.stale).map((p) => p.id).sort(), at).toEqual(pages.map((p) => p.id).sort());
          expect(taintOf(asked), at).toEqual(await naming(pages));
          met.tainted += taintOf(asked).length;
        }
        met.listed += o.due_soon.length + o.stale.length;
        met.left += o.due_soon_others + o.stale_others;
        met.titled += [...near, ...past].filter((p) => p.acl === "internal").length - (o.due_soon.length + o.stale.length);
      }
    }
    // It met what it's about: pages listed, pages left out for their audience, and for their titles alone.
    expect([met.listed > 100, met.left > 20, met.titled > 8, met.tainted > 5], JSON.stringify(met)).toEqual([true, true, true, true]);
  }, 120_000);
});
