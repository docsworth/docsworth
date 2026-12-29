import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, posix } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { type Identity, RESTRICTED } from "../src/core/acl.js";
import { GitHubClient } from "../src/core/github.js";
import { KnowledgeService } from "../src/core/service.js";
import { FUZZ_IDENTITIES, NO_PAGES } from "./acl-fuzz-fixture.js";
import { body, type Rng, rng } from "./acl-oracle.js";
import { acmeOnGitHub, fixedIdentity, NOW, page } from "./helpers.js";

// The links that lead to no page the reader can see, as whoever edits a page and its owners are told of
// them (ui_link_check, ui_dead_links). A hidden page and one that isn't there must read the same. So each
// case is the same pages in two repositories, that differ only in whether the pages linked to are there:
// in one they're there, and hidden from the reader; in the other they never were.

const cleanups: (() => void)[] = [];
afterEach(() => cleanups.splice(0).forEach((c) => c()));

/** On `security` alone: what the reader can't see, in one of the two repositories. */
const TARGETS = ["knowledge/security/vault.md", "knowledge/security/on call (old).md", "knowledge/team-keys.md", "knowledge/runbooks/rotate/caf\u00e9.md", "knowledge/services/vault/index.md", "knowledge/security/break_glass.md"];
const READERS = FUZZ_IDENTITIES.filter((who) => !who.teams.has("security"));
const SITES = [null, "https://docs.example.com/docs/"];

const pick = <T>(r: Rng, xs: readonly T[]): T => xs[Math.floor(r() * xs.length)]!;

/** Ways to write a link to `to` from page `from` that a reader follows as one: relative, by route, into the repository, onto the docs site. */
function destination(r: Rng, from: string, to: string): string {
  const rel = encodeURI(posix.relative(posix.dirname(from), to)).replace(/[()]/g, (c) => (c === "(" ? "%28" : "%29"));
  const route = encodeURI(to.slice("knowledge/".length).replace(/(?:\/index)?\.md$/, "")).replace(/[()]/g, (c) => (c === "(" ? "%28" : "%29"));
  return pick(r, [rel, `./${rel}`, `${rel}#rotate`, `${rel}?plain=1`, rel.replace(/\.md$/, ""), rel.toUpperCase().replace(/^((?:\.\.\/)*)/, "$1"), `/${encodeURI(to)}`.replace(/[()]/g, (c) => (c === "(" ? "%28" : "%29")), `https://github.com/acme/knowledge/blob/main/${encodeURI(to).replace(/[()]/g, "")}`, `/${route}`, `https://docs.example.com/docs/${route}`]);
}
/** The Markdown that makes a link of it. `n`: its own number on the page, for a label no other uses. */
const LINKS: ((d: string, n: number) => string)[] = [
  (d) => `Read [the old guide](${d}) first.`,
  (d) => `Read [the old guide](${d} "Keys and all") first.`,
  (d) => `Read [the old guide](<${d}>) first.`,
  (d) => `Read [the **old** \`guide\`](${d}), then [this](index.md).`,
  // (Of two definitions of one label, redaction leaves the second a placeholder where its page isn't there, and nothing
  // where it's hidden: on screen before any of this, so it's in the next case, not here.)
  (d, n) => `Read [the old guide][old ${n}] first.\n\n[old ${n}]: ${d} "Keys"`,
  (d, n) => `Read [old ${n}] first.\n\n[old ${n}]: ${d}`,
  (d) => `![the old guide](${d})`,
  (d) => `Read <a href="${d}">the old guide</a> first.`,
  (d) => `1. one\n2. read [the old guide](${d})\n3. three`,
  (d) => `- [ ] read [the old guide](${d})`,
  (d) => `| a | b |\n| --- | --- |\n| [the old guide](${d}) | two |`,
  (d) => `> Read [the old guide](${d}).`,
  (d) => `## After [the old guide](${d})\n\nThen the rest.`,
];

interface World {
  service: (who: Identity) => KnowledgeService;
}
/** acme on GitHub with `files`, and with TARGETS where `there`. */
function world(files: Record<string, string>, there: boolean, site: string | null): World {
  const { root, cleanup } = acmeOnGitHub();
  cleanups.push(cleanup);
  const config = join(root, ".knowledge/config.yaml");
  if (site) writeFileSync(config, `${readFileSync(config, "utf8").trimEnd()}\nsite_url: ${site}\n`);
  const hidden = there ? Object.fromEntries(TARGETS.map((path, i) => [path, page({ id: `target-${i}`, title: `Target ${i}`, acl: "security", owner_team: "security" })])) : {};
  for (const [path, text] of Object.entries({ ...files, ...hidden })) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  return {
    service: (who) => {
      const s = new KnowledgeService(root, { ...fixedIdentity(who), github: new GitHubClient("t", { fetch: async () => new Response("{}", { status: 500 }) }) }, () => NOW);
      cleanups.push(() => s.close());
      return s;
    },
  };
}
const both = (files: Record<string, string>, site: string | null) => [world(files, true, site), world(files, false, site)] as const;

/** `n` pages of the readers' teams, each holding `text`'s Markdown for it; some with a title or a description that links to a target too. */
function pages(r: Rng, n: number, text: (from: string) => string): Record<string, string> {
  return Object.fromEntries(
    Array.from({ length: n }, (_, i) => {
      const path = pick(r, ["knowledge/guides", "knowledge/runbooks", "knowledge/onboarding/deep"]) + `/made-${i}.md`;
      const link = () => `[that](${destination(r, path, pick(r, TARGETS))})`;
      const acl = pick(r, ["internal", "internal", "payments"]);
      return [
        path,
        page(
          { id: `made-${i}`, title: r() < 0.15 ? `Page ${i} after ${link()}` : `Page ${i}`, owner_team: acl === "payments" ? "payments" : "platform", acl, ...(r() < 0.15 ? { description: `Before ${link()}` } : {}) },
          `# Page ${i}\n\n## First\n\n${text(path)}\n`,
        ),
      ];
    }),
  );
}
type Rows = Awaited<ReturnType<KnowledgeService["uiDeadLinks"]>>;
const ALL = { all: true, limit: 1000 };

describe("a hidden page and one that isn't there", () => {
  it("are one answer to a page's owners, whole, whatever form its links take", async () => {
    let listed = 0;
    for (const [n, site] of SITES.entries()) {
      const r = rng(101 + n);
      const files = pages(r, 80, (from) => Array.from({ length: 1 + Math.floor(r() * 3) }, (_, i) => pick(r, LINKS)(destination(r, from, pick(r, TARGETS)), i)).join("\n\n"));
      const [there, gone] = both(files, site);
      for (const who of READERS) {
        const [a, b] = [there.service(who), gone.service(who)];
        for (const args of [{}, ALL, { limit: 3 }]) {
          const [x, y] = [await a.uiDeadLinks(args), await b.uiDeadLinks(args)];
          expect(x, `${who.login}, ${JSON.stringify(args)}, ${site}`).toEqual(y);
          listed += x.pages.length;
        }
      }
    }
    expect(listed).toBeGreaterThan(200);
  }, 120_000);

  it("are one answer wherever the page itself reads the same, its links or not, and it says only what that text says", async () => {
    const MADE = 60;
    let same = 0;
    let differ = 0;
    for (const [n, site] of SITES.entries()) {
      const r = rng(202 + n);
      const twice = (from: string) => [0, 1].map(() => LINKS[4]!(destination(r, from, pick(r, TARGETS)), 0)).join("\n\n");
      const files = pages(r, MADE, (from) => (r() < 0.1 ? twice(from) : body(r, from, [...TARGETS, ...NO_PAGES, "knowledge/index.md", "knowledge/guides/made-1.md"], "knowledge")));
      const [there, gone] = both(files, site);
      for (const who of READERS) {
        const [a, b] = [there.service(who), gone.service(who)];
        const rows = async (s: KnowledgeService) => new Map((await s.uiDeadLinks(ALL)).pages.map((p) => [p.id, p] as const));
        const [x, y] = [await rows(a), await rows(b)];
        // On no team, they own no page.
        if (!who.teams.size) expect([x.size, y.size]).toEqual([0, 0]);
        for (let i = 0; who.teams.size && i < MADE; i++) {
          const id = `made-${i}`;
          const read = async (s: KnowledgeService) => {
            const p = await s.uiPage({ id }).catch(() => null);
            return p && { title: p.title, content: p.content, owner: (p as { owner_team: string }).owner_team };
          };
          const [p, q] = [await read(a), await read(b)];
          expect(p === null).toBe(q === null);
          if (!p || !q) expect([x.has(id), y.has(id)]).toEqual([false, false]);
          else if (p.content === q.content && p.title === q.title) {
            expect(x.get(id)).toEqual(y.get(id));
            same++;
          } else differ++;
          // No page is listed but the reader's own teams', nor one that doesn't show them the placeholder.
          if (p && x.has(id)) expect([who.teams.has(p.owner), p.content.includes(RESTRICTED)]).toEqual([true, true]);
        }
      }
    }
    expect(same).toBeGreaterThan(100);
    // The ones that differ on screen already (a path as words, or in code), so the case is there.
    expect(differ).toBeGreaterThan(10);
  }, 120_000);

  it("are one answer to whoever types a path, whatever it is", async () => {
    const r = rng(303);
    const [there, gone] = both(pages(r, 20, () => "Nothing."), null);
    const known = [...TARGETS, ...NO_PAGES, "knowledge/index.md", "knowledge/guides/made-1.md", "knowledge/security/rotate-db-credentials.md", "knowledge/services/payments-api/runbook.md", "knowledge/security", "knowledge", "", "../x", "knowledge/SECURITY/vault.md", "__proto__"];
    for (const who of READERS) {
      const [a, b] = [there.service(who), gone.service(who)];
      for (let i = 0; i < 40; i++) {
        const args = { paths: Array.from({ length: 1 + Math.floor(r() * 5) }, () => pick(r, known)), ...(r() < 0.5 ? { with_acl: pick(r, ["internal", "payments", "security", "nobody"]) } : {}) };
        const [x, y] = [await a.uiLinkCheck(args), await b.uiLinkCheck(args)];
        expect(x).toEqual(y);
        for (const path of args.paths) if (TARGETS.includes(path)) expect(x.none).toContain(path);
      }
    }
  }, 60_000);
});

describe("what's told unasked marks nothing", () => {
  it("for any reader: after both, every ordinary page can still be saved from the tab", async () => {
    const r = rng(404);
    const files = pages(r, 60, (from) => pick(r, LINKS)(destination(r, from, pick(r, [...TARGETS, "knowledge/services/payments-api/runbook.md", "knowledge/index.md"])), 0));
    const { service } = world(files, true, null);
    let given = 0;
    // On both, they own pages for everyone that name a page only one of their teams can see.
    const onBoth: Identity = { ...FUZZ_IDENTITIES[1]!, login: "bo", teams: new Set(["platform", "security"]) };
    for (const who of [...FUZZ_IDENTITIES, onBoth]) {
      const s = service(who);
      const { pages: rows } = (await s.uiDeadLinks({ limit: 1000 })) as Rows;
      given += rows.length;
      await s.uiLinkCheck({ paths: [...TARGETS, "knowledge/services/payments-api/runbook.md", ...Object.keys(files)] });
      expect(await s.uiPage({ id: "index" })).not.toHaveProperty("blocked_by");
      // Nor does it list a page that reading would mark.
      for (const { id } of rows) {
        const one = service(who);
        await one.uiPage({ id });
        const { blocked_by } = (await one.uiPage({ id: "index" })) as { blocked_by?: string[] };
        expect(blocked_by, id).toBeUndefined();
      }
    }
    expect(given).toBeGreaterThan(20);
    expect((await service(onBoth).uiDeadLinks()).others).toBeGreaterThan(5);
  }, 60_000);
});
