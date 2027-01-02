import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { decodeHTML } from "entities";
import { afterAll, describe, expect, it } from "vitest";
import { canSee, type Identity, redactLinks } from "../src/core/acl.js";
import { GitHubClient } from "../src/core/github.js";
import { LOCAL_IDENTITY } from "../src/core/identity.js";
import { loadRepo, type Page } from "../src/core/repo.js";
import { KnowledgeService, RepoLoader } from "../src/core/service.js";
import { body, labelsLeft, leaks, type Rng, rng, routeBody, siteModel } from "./acl-oracle.js";
import { FUZZ_IDENTITIES, NO_PAGES, NO_ROUTES, REPO_PATHS, fuzzRepo, routeRepo } from "./acl-fuzz-fixture.js";
import { FakeGitHub } from "./fake-github.js";
import { acmeOnGitHub, NOW } from "./helpers.js";

// The ACL promise, tested on inputs nobody wrote by hand.
//
// 1. Link redaction against CommonMark's reference parser: random pages reference random
//    pages in every form the generator knows (acl-oracle.ts), and no redacted text may
//    still reach a page its reader can't see. A redaction of a text that reaches only
//    visible pages is counted too: that's the cost of failing closed, and it stays rare.
// 2. Every tool, on random repos: random team ACLs, links and `supersedes`, and random
//    identities. No response may hold a hidden page's id, title, path or description,
//    read as a person would (character references, escapes and percent-encoding decoded).
//
// No seed's time is the check. The slowest, a seed of routes, takes about 7 s alone and went
// past the default 20 s on a machine busy with other work, while the suite runs its files side
// by side; with two suites at once and other work on the machine, a seed of routes that took
// 2 to 5 s alone went past 60 s (2026-12-02). Each test here gets 120 s.
const FUZZ_MS = 120_000;

describe("link redaction, fuzzed against commonmark.js", () => {
  const { repo, cleanup } = fuzzRepo();
  afterAll(cleanup);
  const all = [...repo.pages.map((p) => p.path), ...repo.invalid.map((p) => p.path), ...NO_PAGES];

  it.each([1, 2, 3])("seed %i: no redacted text reaches a hidden page", (seed) => {
    const r = rng(seed);
    let reaching = 0;
    let clean = 0;
    let overRedacted = 0;
    const missed: string[] = [];
    // 3,000 texts, about 1,500 of them reaching only visible pages: at the long run's rate
    // (about 2 in 1,000) 750 put the 0.5% bar within sampling noise.
    for (let i = 0; i < 3000; i++) {
      const who = FUZZ_IDENTITIES[Math.floor(r() * FUZZ_IDENTITIES.length)]!;
      const from = repo.pages[Math.floor(r() * repo.pages.length)]!.path;
      const onlyVisible = r() < 0.5;
      const targets = onlyVisible ? repo.pages.filter((p) => canSee(p, who)).map((p) => p.path) : all;
      const text = body(r, from, targets, repo.config.knowledge_root);
      const out = redactLinks(text, from, repo, who);
      if (leaks(text, from, repo, who).length) {
        reaching++;
        const left = [...leaks(out, from, repo, who), ...labelsLeft(text, out, from, repo, who)];
        if (left.length && missed.length < 3) missed.push(`${from} as [${[...who.teams]}]:\n${text}\n→ ${left.join("; ")}`);
      } else if (onlyVisible) {
        clean++;
        if (out !== text) overRedacted++;
      }
    }
    expect(missed.join("\n---\n")).toBe("");
    expect(reaching, "the run reached hidden pages").toBeGreaterThan(150);
    expect(overRedacted / clean, `${overRedacted} of ${clean} texts reaching only visible pages were redacted`).toBeLessThan(0.005);
  }, FUZZ_MS);
});

// The same on a docs site (the owner's decision, 2026-11-13): links as routes, by slug, id,
// number prefix and file stem, relative from a page's URL, and as URLs on `site_url` and on
// services that only look like it. A route naming nothing fails closed; a repo path outside
// the knowledge root (`/src`) keeps its label, and counts toward over-redaction.
describe("link redaction of routes, fuzzed against an independent model of Docusaurus", () => {
  const { repo, cleanup } = routeRepo();
  afterAll(cleanup);

  it.each([1, 2, 3])("seed %i: no redacted text reaches a hidden page", (seed) => {
    const r = rng(seed);
    let reaching = 0;
    let clean = 0;
    let overRedacted = 0;
    const missed: string[] = [];
    // 6,000 texts, about 2,400 of them reaching only visible pages or repo paths: at the long
    // run's rate (about 3 in 1,000) that puts the 0.5% bar past sampling noise.
    for (let i = 0; i < 6000; i++) {
      const who = FUZZ_IDENTITIES[Math.floor(r() * FUZZ_IDENTITIES.length)]!;
      const from = repo.pages[Math.floor(r() * repo.pages.length)]!.path;
      const onlyVisible = r() < 0.5;
      const site = siteModel(repo, who);
      // A visible page whose route a hidden one shares is hidden there (hidden wins).
      const visible = repo.pages.filter((p) => canSee(p, who) && site.routes.get(site.pageUrl.get(p.path)!) === false).map((p) => p.path);
      const targets = onlyVisible ? [...visible, ...REPO_PATHS.filter((p) => !site.routes.has(p))] : [...repo.pages.map((p) => p.path), ...repo.invalid.map((p) => p.path), ...NO_ROUTES, ...REPO_PATHS];
      const text = routeBody(r, from, targets, site);
      const out = redactLinks(text, from, repo, who);
      if (leaks(text, from, repo, who).length) {
        reaching++;
        const left = [...leaks(out, from, repo, who), ...labelsLeft(text, out, from, repo, who)];
        if (left.length && missed.length < 3) missed.push(`${from} as [${[...who.teams]}]:\n${text}\n→ ${left.join("; ")}`);
      } else if (onlyVisible) {
        clean++;
        if (out !== text) overRedacted++;
      }
    }
    expect(missed.join("\n---\n")).toBe("");
    expect(reaching, "the run reached hidden pages").toBeGreaterThan(150);
    expect(overRedacted / clean, `${overRedacted} of ${clean} texts reaching only visible pages were redacted`).toBeLessThan(0.005);
  }, FUZZ_MS);
});

/**
 * A random repo: the acme example plus pages with random audiences, links and supersedes, and
 * titles that may name a random page by its path, as free text does, a third of them with a mark in it.
 */
function randomRepo(r: Rng) {
  const acme = acmeOnGitHub();
  const base = loadRepo(acme.root);
  const pick = <T>(xs: readonly T[]) => xs[Math.floor(r() * xs.length)]!;
  const dirs = ["knowledge", "knowledge/runbooks", "knowledge/security", "knowledge/services/ledger", "knowledge/fz"];
  const teams = ["internal", "internal", "platform", "payments", "security", "sre"];
  const extra = Array.from({ length: 12 }, (_, n) => ({
    path: `${pick(dirs)}/fz-${n}-${pick(["kestrel", "otter", "lynx"])}.md`,
    id: `fz-${n}x`,
    title: `Fuzz page ${n} ${pick(["kestrel", "otter", "lynx"])}`,
    description: `Fuzz description ${n} of a page`,
    acl: pick(teams),
  }));
  const ids = [...base.pages.map((p) => p.id), ...extra.map((p) => p.id)];
  const paths = [...base.pages.map((p) => p.path), ...base.invalid.map((p) => p.path), ...extra.map((p) => p.path)];
  // Mostly a page that may be a team's: the extra pages, whose audience is random, and acme's team pages.
  const teamPaths = [...extra.map((p) => p.path), ...base.pages.filter((p) => p.acl !== "internal").map((p) => p.path)];
  for (const p of extra) if (r() < 0.75) {
    const path = pick(r() < 0.8 ? teamPaths : paths);
    p.title += ` see ${r() < 0.33 ? `${path.slice(0, -6)}${pick(["**", "~", "`", "["])}${path.slice(-6)}` : path}`;
  }
  for (const p of extra) {
    const verified = pick(["2026-10-20", "2026-01-05"]); // fresh, or past its SLA
    const supersedes = Array.from({ length: Math.floor(r() * 3) }, () => pick(ids));
    const abs = join(acme.root, p.path);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(
      abs,
      `---\ntitle: ${JSON.stringify(p.title)}\nid: ${p.id}\ntype: ${pick(["runbook", "guide"])}\nstatus: ${pick(["canonical", "canonical", "draft"])}\nowner_team: ${pick(teams.slice(2))}\nlast_verified: ${verified}\nreview_every: 90d\nacl: ${p.acl}\ndescription: ${p.description}\n${supersedes.length ? `supersedes: [${supersedes.join(", ")}]\n` : ""}---\n# ${p.title}\n\n${body(r, p.path, paths, "knowledge", 2 + Math.floor(r() * 4))}\n`,
    );
  }
  return acme;
}

const traces = (p: Page) => [p.id, p.title, p.path, p.path.slice("knowledge/".length), p.description].filter((s): s is string => Boolean(s));

/** A text read past its marks, as an agent reads one: all but a `_`, which can be a name's own. */
const past = (s: string) => s.replace(/[*~`[\]]/g, "");

/** Every string in a response, read as a person would, and past its marks. */
function readable(value: unknown, out: string[] = []): string[] {
  if (typeof value === "string") {
    const text = decodeHTML(value).replace(/\\([!-/:-@[-`{-~])/g, "$1");
    out.push(text, past(text), text.replace(/(?:%[0-9a-f]{2})+/gi, (s) => {
      try {
        return decodeURIComponent(s);
      } catch {
        return s;
      }
    }));
  } else if (value && typeof value === "object") for (const v of Object.values(value)) readable(v, out);
  return out;
}

async function settle(fn: () => Promise<unknown>): Promise<unknown> {
  try {
    return await fn();
  } catch (err) {
    return { error: `${(err as { code?: string }).code ?? "?"}: ${(err as Error).message}` };
  }
}

describe("every tool, on random repos", () => {
  it.each([11, 12])("seed %i: no response holds a hidden page's id, title, path or description", async (seed) => {
    const r = rng(seed);
    const acme = randomRepo(r);
    try {
      const repo = loadRepo(acme.root);
      expect(repo.pages.filter((p) => p.id.startsWith("fz-")).length).toBe(12);
      const gh = new FakeGitHub("acme/knowledge", "acme", { tok: { login: "u", teams: [], push: true } }, acme.root);
      const identities: Identity[] = [LOCAL_IDENTITY, ...FUZZ_IDENTITIES.slice(1), { mode: "github", login: "sre", teams: new Set(["sre", "security"]), repoAccess: true, canWrite: true }];
      let hiddenSeen = 0;
      let titlesNaming = 0;
      for (const who of identities) {
        // Positions on, as serve's shared load has them: ui_search's phrases read them.
        const s = new KnowledgeService(acme.root, { get: async () => who, fresh: async () => who, github: who.mode === "github" ? new GitHubClient("tok", { fetch: gh.fetch }) : null }, () => NOW, new RepoLoader(acme.root, { positions: true }));
        const hidden = repo.pages.filter((p) => !canSee(p, who));
        const visible = repo.pages.filter((p) => canSee(p, who));
        hiddenSeen += hidden.length;
        titlesNaming += visible.filter((v) => hidden.some((h) => past(v.title).includes(h.path))).length;
        const check = (what: string, response: unknown) => {
          const strings = readable(response);
          for (const p of hidden)
            for (const t of traces(p))
              if (strings.some((x) => x.includes(t))) throw new Error(`${what} as [${[...who.teams]}] holds \`${t}\` of hidden page ${p.id}`);
        };
        check("stale()", await s.stale());
        for (const path of ["", "runbooks", "security", "services", "services/ledger", "fz"]) check(`list(${path})`, await settle(() => s.list({ path })));
        for (const type of ["runbook", "guide", "adr", "service", "policy"] as const) check(`list(${type})`, await s.list({ type }));
        // With include_stale too: a page that isn't citable shows its text, and its redaction, only then.
        for (const p of visible) {
          check(`read(${p.id})`, await s.read({ id: p.id }));
          check(`read(${p.id}, include_stale)`, await s.read({ id: p.id, include_stale: true }));
          check(`ui_page(${p.id})`, await s.uiPage({ id: p.id }));
        }
        check("ui_overview()", await s.uiOverview());
        check("ui_graph()", await s.uiGraph());
        const asked = new Set<string>(); // each search once: made again for another hidden page, all 655 were answered the same
        for (const p of hidden) {
          for (const query of [p.title, p.id, p.description ?? p.title, "kestrel otter lynx fuzz page"]) {
            if (asked.has(query)) continue;
            asked.add(query);
            check(`search(${query})`, await s.search({ query }));
            check(`search(${query}, include_stale)`, await s.search({ query, include_stale: true }));
            // People's search too, and the word being typed (its completions and corrections), and
            // quoted: with include_stale, which returns all a plain search does and the gated pages.
            for (const q of [query, query.slice(0, -1), `"${query}"`]) check(`ui_search(${q}, include_stale)`, await settle(() => s.uiSearch({ query: q, include_stale: true })));
          }
          const unknown = (await settle(() => s.read({ id: "zz-unknown" }))) as { error: string };
          const read = (await settle(() => s.read({ id: p.id }))) as { error: string };
          expect(read.error.replace(p.id, "X")).toBe(unknown.error.replace("zz-unknown", "X"));
        }
      }
      expect(hiddenSeen, "the identities had pages hidden from them").toBeGreaterThan(20);
      expect(titlesNaming, "visible pages' titles named pages hidden from them").toBeGreaterThan(5);
      expect(gh.violations).toEqual([]);
    } finally {
      acme.cleanup();
    }
  }, FUZZ_MS);
});
