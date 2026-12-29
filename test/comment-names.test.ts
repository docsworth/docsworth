import { afterAll, describe, expect, it } from "vitest";
import type { Identity } from "../src/core/acl.js";
import { commentContext, pagesNamed } from "../src/core/comment-names.js";
import { textFor } from "../src/core/page-text.js";
import type { Page, Repo } from "../src/core/repo.js";
import { fuzzRepo, routeRepo } from "./acl-fuzz-fixture.js";
import { body, leaks, rng, routeBody, siteModel } from "./acl-oracle.js";
import { makeRepo, page } from "./helpers.js";
import { mirrorPage } from "./mirror-helpers.js";

// The pages a comment's text names (R11). Too few, and a page that moves away later no longer hides
// the comments naming it. Checked against test/acl-oracle.ts, which reads links by commonmark.js and
// knows nothing of redaction.

const FROM = "knowledge/runbooks/deploy-production.md";
const EVERYONE = (repo: Repo): Identity => ({ mode: "github", login: "x", teams: new Set(repo.pages.map((p) => p.acl)), repoAccess: true, canWrite: true });
const ONE_HIDDEN: Identity = { mode: "github", login: "x", teams: new Set(), repoAccess: true, canWrite: true };
/** `repo` with only `p` out of sight. */
const HIDING = new Map<Page, Repo>(); // each kept: redaction builds an index per repo object
function hiding(repo: Repo, p: Page): Repo {
  let r = HIDING.get(p);
  if (!r) HIDING.set(p, (r = { ...repo, pages: repo.pages.map((q) => ({ ...q, acl: q === p ? "hidden-team" : "internal" })), invalid: [] }));
  return r;
}

describe("pagesNamed", () => {
  const { repo, cleanup } = fuzzRepo();
  afterAll(cleanup);
  const named = (text: string) => pagesNamed(text, FROM, repo)?.map((n) => n.id).sort();
  const idOf = (path: string) => repo.byPath.get(path)!.id;

  it("names nothing in plain text, though it holds words a page is called by", () => {
    expect(named("It holds at 5% for 15 minutes. The glossary doesn't say so, does it?")).toEqual([]);
  });

  it("a folder's own page, by a link that names no part of it", () => {
    const small = makeRepo({
      "knowledge/index.md": page({ id: "home", title: "Home" }),
      "knowledge/runbooks/README.md": page({ id: "runbooks", title: "Runbooks", acl: "platform" }),
      "knowledge/runbooks/a.md": page({ id: "a", title: "A" }),
      "knowledge/notes/index.md": page({ id: "notes", title: "Notes" }),
    });
    const at = (text: string) => pagesNamed(text, "knowledge/runbooks/a.md", small)?.map((n) => n.id);
    // Each read as redaction does: from the page's file, and from its own route on a docs site.
    expect(at("[up](../)")).toEqual(["home", "runbooks"]);
    expect(at("[here](./)")).toEqual(["runbooks", "a"]);
    expect(at("[here](.)")).toEqual(["runbooks", "a"]);
    expect(at("[beside](../notes/)")).toEqual(["notes"]);
    small.cleanup();
  });

  it("gives each page with the audience it has now", () => {
    expect(pagesNamed("See [the drill](../team-secret.md).", FROM, repo)).toEqual([{ id: idOf("knowledge/team-secret.md"), acl: "security" }]);
  });

  it.each([
    ["an inline link", "[x](../security/on%20call%20(old).md)", ["knowledge/security/on call (old).md"]],
    ["a reference", "[x][r]\n\n[r]: ../team-secret.md", ["knowledge/team-secret.md"]],
    ["an anchor", '<a href="../security/break_glass.md">x</a>', ["knowledge/security/break_glass.md"]],
    ["a bare path", "it's in knowledge/team-secret.md now", ["knowledge/team-secret.md"]],
    ["a GitHub URL", "https://github.com/acme/knowledge/blob/main/knowledge/team-secret.md", ["knowledge/team-secret.md"]],
    ["character references", "[x](../team&#45;secret.md)", ["knowledge/team-secret.md"]],
    ["a path cut up by marks", "knowledge/team-**sec**ret.md", ["knowledge/team-secret.md"]],
    // Redaction can't tell two runs of letters outside ASCII apart, so nor can this: both, never neither.
    ["letters outside ASCII, encoded", "[x](../security/%E6%97%A5%E6%9C%AC.md)", ["knowledge/security/日本.md", "knowledge/security/\u{1d504}.md"]],
    ["two pages", "[x](../team-secret.md) and [y](../services/ledger/caf%C3%A9.md)", ["knowledge/team-secret.md", "knowledge/services/ledger/café.md"]],
  ])("reads %s", (_what, text, paths) => {
    expect(named(text)).toEqual(paths.map(idOf).sort());
  });

  it("finds one page among many called the same", () => {
    const many = Object.fromEntries(Array.from({ length: 60 }, (_, i) => [`knowledge/area-${i}/index.md`, page({ id: `area-${i}`, title: `Area ${i}`, acl: i % 2 ? "internal" : "platform" })]));
    const r = makeRepo({ "knowledge/index.md": page({ id: "home", title: "Home" }), ...many });
    try {
      expect(pagesNamed("[x](area-40/index.md)", "knowledge/index.md", r)).toEqual([{ id: "area-40", acl: "platform" }]);
    } finally {
      r.cleanup();
    }
  });

  it("refuses one that names a page in a way it can't place, rather than give the others alone", () => {
    const cut = "knowledge/team-<!-- a --!> b -->secret.md"; // a browser ends the comment at `--!>`
    expect(named(`[x](rollback-deploy.md)`)).toEqual([idOf("knowledge/runbooks/rollback-deploy.md")]);
    expect(pagesNamed(`[x](rollback-deploy.md), then ${cut}`, FROM, repo)).toBeNull();
  });

  it("refuses a text that names more pages than a comment would", () => {
    const many = Object.fromEntries(Array.from({ length: 200 }, (_, i) => [`knowledge/p${i}.md`, page({ id: `p${i}`, title: `Page ${i}` })]));
    const r = makeRepo({ "knowledge/index.md": page({ id: "home", title: "Home" }), ...many });
    try {
      const links = (n: number) => Array.from({ length: n }, (_, i) => `[x](p${i}.md)`).join(" ");
      expect(pagesNamed(links(20), "knowledge/index.md", r)).toHaveLength(20);
      expect(pagesNamed(links(200), "knowledge/index.md", r)).toBeNull();
    } finally {
      r.cleanup();
    }
  });
});

/** Each page of `targets` that `text` reaches, by the oracle, is among those it's said to name. */
function heldTo(repo: Repo, textOf: (r: () => number, from: string, targets: string[]) => string, seed: number, count: number) {
  const r = rng(seed);
  const everyone = EVERYONE(repo);
  const all = repo.pages.map((p) => p.path);
  const missed: string[] = [];
  let [reached, refused, texts] = [0, 0, 0];
  for (let i = 0; i < count; i++) {
    const from = repo.pages[Math.floor(r() * repo.pages.length)]!.path;
    const targets = [all[Math.floor(r() * all.length)]!, all[Math.floor(r() * all.length)]!];
    const text = textOf(r, from, targets);
    // Only what its author would be shown whole is ever asked (service.ts refuses the rest first).
    if (textFor(repo, [], from, everyone, text) !== text) continue;
    texts++;
    const got = pagesNamed(text, from, repo);
    if (got === null) {
      refused++;
      continue;
    }
    const ids = new Set(got.map((n) => n.id));
    for (const path of new Set(targets)) {
      const p = repo.byPath.get(path)!;
      if (!leaks(text, from, hiding(repo, p), ONE_HIDDEN).length) continue;
      reached++;
      if (!ids.has(p.id)) missed.push(`${from} names ${path}:\n${text}`);
    }
    expect(got.length, text).toBeLessThanOrEqual(new Set(targets).size + 2);
  }
  expect(missed.slice(0, 3).join("\n---\n")).toBe("");
  return { reached, refused, texts };
}

describe("pagesNamed, against the oracle", () => {
  const paths = fuzzRepo();
  const site = routeRepo();
  afterAll(() => (paths.cleanup(), site.cleanup()));

  it("holds every page a text reaches by its path, in random forms", () => {
    const { reached, refused, texts } = heldTo(paths.repo, (r, from, targets) => body(r, from, targets, paths.repo.config.knowledge_root), 7, 250);
    expect(reached, "the run named pages").toBeGreaterThan(80);
    // Refused: paths cut in ways no one types (a comment inside another's end, say).
    expect(refused / texts, `${refused} of ${texts} refused`).toBeLessThan(0.05);
  }, 120_000);

  it("and by its route, on a docs site", () => {
    const model = siteModel(site.repo, EVERYONE(site.repo));
    const { reached, refused, texts } = heldTo(site.repo, (r, from, targets) => routeBody(r, from, targets, model), 7, 250);
    expect(reached, "the run named pages").toBeGreaterThan(80);
    expect(refused / texts, `${refused} of ${texts} refused`).toBeLessThan(0.05);
  }, 120_000);

  it("names each page of a docs site from a plain link to its route", () => {
    const model = siteModel(site.repo, EVERYONE(site.repo));
    const everyone = EVERYONE(site.repo);
    let asked = 0;
    for (const p of site.repo.pages) {
      const text = `See [it](https://docs.example.com/docs/${model.pageUrl.get(p.path)}).`;
      if (textFor(site.repo, [], FROM, everyone, text) !== text) continue; // a route it shares with one that didn't load
      asked++;
      expect(pagesNamed(text, FROM, site.repo)?.map((n) => n.id), `${p.path} by ${text}`).toContain(p.id);
    }
    expect(asked).toBeGreaterThan(site.repo.pages.length - 4);
  }, 60_000);
});

describe("commentContext", () => {
  const { repo, cleanup } = fuzzRepo();
  afterAll(cleanup);
  const on = repo.byPath.get(FROM)!;
  const who = (...teams: string[]): Identity => ({ mode: "github", login: "a", teams: new Set(teams), repoAccess: true, canWrite: true });
  const LINK = "The drill is in [Break glass](../security/break_glass.md), ask first.";

  it("shows none of a text that names a page the reader can't see, and all of it to one who can", () => {
    expect(commentContext(repo, [], on, who("platform")).shown(LINK)).toBeNull();
    expect(commentContext(repo, [], on, who("security")).shown(LINK)).toBe(LINK);
  });

  it("and of one that names a mirrored page the reader can't see", () => {
    const secret = mirrorPage("SEC", "123", "Incident drill", "text", { acl: "security" });
    const text = `The old one is [the drill](${secret.url}), I think.`;
    expect(commentContext(repo, [secret], on, who("platform")).shown(text)).toBeNull();
    expect(commentContext(repo, [secret], on, who("security")).shown(text)).toBe(text);
  });

  it("shows a link to no page as pages show one, to everyone", () => {
    const shown = commentContext(repo, [], on, who("platform")).shown("Was [Old name](../gone/away.md), I think.");
    expect(shown).toContain("[restricted page]");
    expect(shown).not.toContain("Old name");
  });

  it("gives the teams a shown text's pages are for", () => {
    expect(commentContext(repo, [], on, who("security", "payments")).teams(LINK)).toEqual(["security"]);
    expect(commentContext(repo, [], on, who("security", "payments")).teams("Nothing here.")).toEqual([]);
  });

  it("the same teams as asking of each one, in random forms", () => {
    const reader = who(...new Set(repo.pages.map((p) => p.acl)), "on-no-page");
    const ctx = commentContext(repo, [], on, reader);
    const r = rng(11);
    let [some, none] = [0, 0];
    for (let i = 0; i < 200; i++) {
      const text = body(r, FROM, [0, 1].map(() => repo.pages[Math.floor(r() * repo.pages.length)]!.path), repo.config.knowledge_root);
      const mine = textFor(repo, [], FROM, reader, text);
      const each = [...reader.teams].filter((t) => textFor(repo, [], FROM, { ...reader, teams: new Set([...reader.teams].filter((x) => x !== t)) }, text) !== mine);
      expect(ctx.teams(text), text).toEqual(each);
      each.length ? some++ : none++;
    }
    expect(Math.min(some, none), `${some} name a team's page, ${none} none`).toBeGreaterThan(30);
  }, 60_000);
});
