import { afterEach, describe, expect, it } from "vitest";
import type { Identity } from "../src/core/acl.js";
import { fromRoot, inFull } from "../src/core/from-root.js";
import { checkDestination, linkingPages, MOVE_TO_SHAPE, planMoves, rewriteLinks } from "../src/core/move.js";
import { run } from "../scripts/fuzz-move-links.js";
import { makeRepo, page } from "./helpers.js";

// Moving a page rewrites the links that name it, and its own (R2, R5): each still names the same
// file, with its query and fragment, or the move is refused. The property test holds the rewrite
// to an oracle written apart from it (scripts/fuzz-move-links.ts: commonmark.js's HTML, read by an
// HTML5 parser, each href resolved as a browser resolves it).

const FROM = "knowledge/runbooks/deploy.md";
const TO = "knowledge/ops/release/ship.md";
const MOVES = planMoves(FROM, TO, ["knowledge/runbooks/deploy.assets/a.png", "knowledge/runbooks/deploy.assets/sub/b c.png"]);
const body = (r: ReturnType<typeof rewriteLinks>) => ("body" in r ? r.body : `refused: ${JSON.stringify(r.refused)}`);

describe("fromRoot: a path given from the repository's top, or from the knowledge root", () => {
  it.each([
    ["knowledge", "knowledge/a.md", "a.md"],
    ["knowledge", "a.md", "a.md"],
    ["knowledge", "knowledge", ""],
    ["knowledge", "knowledge-old/a.md", "knowledge-old/a.md"],
    ["knowledge", "knowledge/knowledge/a.md", "knowledge/a.md"],
    ["docs/kb", "docs/kb/a.md", "a.md"],
    ["docs/kb", "docs/a.md", "docs/a.md"],
  ])("in %s, %s is %s", (root, given, under) => {
    expect(fromRoot(root, given)).toBe(under);
  });

  it("reads what `inFull` gives as the path it was given for, which is left alone where it can be", () => {
    for (const under of ["a.md", "knowledge", "knowledge/a.md", "knowledge/knowledge/a.md", "knowledge-old/a.md"]) expect(fromRoot("knowledge", inFull("knowledge", under)), under).toBe(under);
    expect([inFull("knowledge", "ops/a.md"), inFull("knowledge", "knowledge/a.md")]).toEqual(["ops/a.md", "knowledge/knowledge/a.md"]);
  });
});

describe("checkDestination (R4's shape)", () => {
  it("takes a path under the knowledge root, ending .md", () => {
    expect(checkDestination("knowledge", "ops/release/ship.md", FROM)).toEqual({ path: TO });
    expect(checkDestination("knowledge/", "Ship_It.v2.md", FROM)).toEqual({ path: "knowledge/Ship_It.v2.md" });
  });
  it.each([
    ["a number", 42],
    ["nothing", ""],
    ["no .md", "ops/ship"],
    ["only .md", "ops/.md"],
    ["a dot segment", "ops/../ship.md"],
    ["a dot first", "ops/.hidden.md"],
    ["an absolute path", "/ops/ship.md"],
    ["an empty segment", "ops//ship.md"],
    ["a space", "ops/my ship.md"],
    ["a backslash", "ops\\ship.md"],
    ["a percent", "ops/a%2Fb.md"],
    ["an .assets directory", "deploy.assets/ship.md"],
    ["too long", `${"a/".repeat(100)}x.md`],
  ])("refuses %s", (_, moveTo) => {
    expect(checkDestination("knowledge", moveTo, FROM)).toEqual({ refused: MOVE_TO_SHAPE });
  });
  it("refuses the page's own path", () => {
    expect(checkDestination("knowledge", "runbooks/deploy.md", FROM)).toEqual({ refused: "`move_to` is the page's own path" });
  });
});

describe("planMoves", () => {
  it("moves the page, its attachments under the new page's .assets, and uploads by their old path", () => {
    expect([...planMoves(FROM, TO, ["knowledge/runbooks/deploy.assets/a.png", "knowledge/runbooks/elsewhere.png"], ["new.png"])]).toEqual([
      [FROM, TO],
      ["knowledge/runbooks/deploy.assets/a.png", "knowledge/ops/release/ship.assets/a.png"],
      ["knowledge/runbooks/deploy.assets/new.png", "knowledge/ops/release/ship.assets/new.png"],
    ]);
  });
});

describe("rewriteLinks: the moved page's own links (R2)", () => {
  it.each([
    ["a sibling", "[x](rollback.md)", "[x](../../runbooks/rollback.md)"],
    ["a fragment and a title", '[x](rollback.md#steps "Steps")', '[x](../../runbooks/rollback.md#steps "Steps")'],
    ["a query", "[x](rollback.md?plain=1)", "[x](../../runbooks/rollback.md?plain=1)"],
    ["angle brackets and a space", "[x](<my page.md>)", "[x](<../../runbooks/my%20page.md>)"],
    ["an encoded space", "[x](my%20page.md)", "[x](../../runbooks/my%20page.md)"],
    ["parentheses", "[x](p%281%29.md)", "[x](../../runbooks/p%281%29.md)"],
    ["a reference definition", "[x][r]\n\n[r]: ../guides/g.md", "[x][r]\n\n[r]: ../../guides/g.md"],
    ["its own attachment", "![d](deploy.assets/a.png)", "![d](ship.assets/a.png)"],
    ["a nested attachment", "![d](<deploy.assets/sub/b c.png>)", "![d](<ship.assets/sub/b%20c.png>)"],
    ["itself", "[top](deploy.md#top)", "[top](ship.md#top)"],
    ["a root-relative link to itself", "[me](/knowledge/runbooks/deploy.md)", "[me](/knowledge/ops/release/ship.md)"],
    ["a root-relative link elsewhere, unchanged", "[g](/knowledge/guides/g.md)", "[g](/knowledge/guides/g.md)"],
    ["an external link, unchanged", "[e](https://example.com/deploy.md)", "[e](https://example.com/deploy.md)"],
    ["an in-page fragment, unchanged", "[s](#steps)", "[s](#steps)"],
    ["a link in code, unchanged", "`[x](rollback.md)`", "`[x](rollback.md)`"],
    ["a first segment that reads as a scheme", "[x](../a:b/c.md)", "[x](../../a:b/c.md)"],
    // An entity in a destination is decoded: `a&amp;b.md` names a&b.md. A file named a&amp;b.md is
    // linked with the & escaped, and stays so.
    ["an entity, which names the file it decodes to", "[x](a&amp;b.md)", "[x](../../runbooks/a\\&b.md)"],
    ["a name that spells an entity", "[x](a\\&amp;b.md)", "[x](../../runbooks/a\\&amp;b.md)"],
  ])("%s", (_, before, after) => {
    expect(body(rewriteLinks(`# Deploy\n\n${before}\n`, FROM, TO, MOVES))).toBe(`# Deploy\n\n${after}\n`);
  });

  it("leaves the text's bytes outside the destinations as they were", () => {
    const text = "# D\r\n\r\nSee [x](rollback.md) and *more*  \r\ntrailing\r\n";
    expect(body(rewriteLinks(text, FROM, TO, MOVES))).toBe("# D\r\n\r\nSee [x](../../runbooks/rollback.md) and *more*  \r\ntrailing\r\n");
  });

  it("changes nothing when the directory stays and nothing it names moves", () => {
    const r = rewriteLinks("[x](rollback.md) [y](../guides/g.md)\n", FROM, "knowledge/runbooks/ship.md", planMoves(FROM, "knowledge/runbooks/ship.md", []));
    expect(r).toEqual({ body: "[x](rollback.md) [y](../guides/g.md)\n", rewritten: 0 });
  });
});

describe("rewriteLinks: a page that links to the moved one (R2)", () => {
  const V = "knowledge/guides/onboarding.md";
  it.each([
    ["relative", "[d](../runbooks/deploy.md)", "[d](../ops/release/ship.md)"],
    ["with ./", "[d](./../runbooks/deploy.md#steps)", "[d](../ops/release/ship.md#steps)"],
    ["root-relative", "[d](/knowledge/runbooks/deploy.md?x=1#y)", "[d](/knowledge/ops/release/ship.md?x=1#y)"],
    ["an image of its attachment", "![a](../runbooks/deploy.assets/a.png)", "![a](../ops/release/ship.assets/a.png)"],
    ["a reference", "[d][dep]\n\n[dep]: <../runbooks/deploy.md> 'Deploy'", "[d][dep]\n\n[dep]: <../ops/release/ship.md> 'Deploy'"],
    ["another page, unchanged", "[r](../runbooks/rollback.md)", "[r](../runbooks/rollback.md)"],
  ])("%s", (_, before, after) => {
    expect(body(rewriteLinks(`${before}\n`, V, V, MOVES))).toBe(`${after}\n`);
  });
});

describe("rewriteLinks refuses what it can't keep naming the same file (R5)", () => {
  it("a relative link out of the repo, from a text that changes directory", () => {
    expect(rewriteLinks("[x](../../../outside.md)\n", FROM, TO, MOVES)).toEqual({ refused: { dest: "../../../outside.md", target: null } });
  });

  it("a link Docsworth and a browser read as two files, where one of them moves", () => {
    // decodeURI keeps %23 encoded: to Docsworth this names `deploy%23x.md`, to a browser `deploy#x.md`.
    const moves = planMoves("knowledge/runbooks/deploy#x.md", TO, []);
    expect(rewriteLinks("[x](../runbooks/deploy%23x.md)\n", "knowledge/guides/g.md", "knowledge/guides/g.md", moves)).toEqual({
      refused: { dest: "../runbooks/deploy%23x.md", target: "knowledge/runbooks/deploy%23x.md" },
    });
    // Where neither reading moves and the text stays, it's left.
    expect(rewriteLinks("[x](../runbooks/other%23x.md)\n", "knowledge/guides/g.md", "knowledge/guides/g.md", moves)).toEqual({ body: "[x](../runbooks/other%23x.md)\n", rewritten: 0 });
  });

  it("a target whose name holds `#`, which no link here can name", () => {
    const r = rewriteLinks("[x](<a#b.md>)\n[y](q%3Fs.md)\n", FROM, TO, MOVES);
    expect("refused" in r).toBe(true);
  });

  it("a link it can't locate in the source: the whole parse catches it", () => {
    // linkSpans stops at 32 nested parentheses; commonmark.js doesn't. So this one is never
    // rewritten, and from the new directory it would name another file.
    const deep = `${"(".repeat(33)}x${")".repeat(33)}`;
    const text = `[x](rollback${deep}.md)\n`;
    expect(rewriteLinks(text, FROM, TO, MOVES)).toEqual({ refused: { dest: expect.stringContaining("rollback"), target: expect.stringContaining("knowledge/runbooks/rollback") } });
  });
});

describe("linkingPages: only pages the caller can see (R3)", () => {
  const cleanups: (() => void)[] = [];
  afterEach(() => cleanups.splice(0).forEach((c) => c()));
  const platform: Identity = { mode: "github", login: "alice", teams: new Set(["platform"]), repoAccess: true, canWrite: true };

  it("finds visible pages by CommonMark's and the loader's reading, and never a hidden one", () => {
    const repo = makeRepo({
      "knowledge/runbooks/deploy.md": page({ id: "rb-deploy" }, "# Deploy\n\n[self](deploy.md)\n"),
      "knowledge/guides/a.md": page({ id: "g-a" }, "[d](../runbooks/deploy.md)\n"),
      "knowledge/guides/b.md": page({ id: "g-b" }, "![shot](../runbooks/deploy.assets/a.png)\n"),
      "knowledge/guides/c.md": page({ id: "g-c" }, "[d][r]\n\n[r]: /knowledge/runbooks/deploy.md\n"),
      "knowledge/guides/none.md": page({ id: "g-none" }, "[r](../runbooks/rollback.md)\n"),
      "knowledge/guides/hidden.md": page({ id: "g-hidden", acl: "security" }, "[d](../runbooks/deploy.md)\n"),
    });
    cleanups.push(repo.cleanup);
    const moved = repo.byId.get("rb-deploy")!;
    const moves = planMoves(moved.path, TO, ["knowledge/runbooks/deploy.assets/a.png"]);
    expect(linkingPages(repo, platform, moves).map((p) => p.id).sort()).toEqual(["g-a", "g-b", "g-c"]);
    expect(linkingPages(repo, { ...platform, teams: new Set(["platform", "security"]) }, moves).map((p) => p.id).sort()).toEqual(["g-a", "g-b", "g-c", "g-hidden"]);
  });

  it("finds a page whose link a browser reads as the moved file where Docsworth reads another, so its rewrite is refused (Codex's branch review)", () => {
    // `odd%23name.md`: Docsworth (decodeURI) keeps the `%23`, a browser reads `odd#name.md`.
    const repo = makeRepo({
      "knowledge/runbooks/odd#name.md": page({ id: "rb-odd" }),
      "knowledge/guides/a.md": page({ id: "g-a" }, "[o](../runbooks/odd%23name.md)\n"),
      "knowledge/guides/hidden.md": page({ id: "g-hidden", acl: "security" }, "[o](../runbooks/odd%23name.md)\n"),
    });
    cleanups.push(repo.cleanup);
    const moved = repo.byId.get("rb-odd")!;
    const moves = planMoves(moved.path, "knowledge/runbooks/odd.md", []);
    const found = linkingPages(repo, platform, moves);
    expect(found.map((p) => p.id)).toEqual(["g-a"]);
    expect(rewriteLinks(found[0]!.body, found[0]!.path, found[0]!.path, moves)).toEqual({ refused: { dest: "../runbooks/odd%23name.md", target: "knowledge/runbooks/odd%23name.md" } });
  });
});

describe("Codex's final branch review", () => {
  const cleanups: (() => void)[] = [];
  afterEach(() => cleanups.splice(0).forEach((c) => c()));
  const platform: Identity = { mode: "github", login: "alice", teams: new Set(["platform"]), repoAccess: true, canWrite: true };

  it("reads a link as a browser does, dot segments resolved before it's decoded: `a%2Fb/..` climbs out of one segment", () => {
    // A browser resolves `a%2Fb/..` as one segment and its `..`, then the server decodes `odd%23name.md`.
    const repo = makeRepo({
      "knowledge/runbooks/odd#name.md": page({ id: "rb-odd" }),
      "knowledge/guides/a.md": page({ id: "g-a" }, "[o](../runbooks/a%2Fb/../odd%23name.md)\n"),
    });
    cleanups.push(repo.cleanup);
    const moved = repo.byId.get("rb-odd")!;
    const moves = planMoves(moved.path, "knowledge/runbooks/odd.md", []);
    const found = linkingPages(repo, platform, moves);
    expect(found.map((p) => p.id)).toEqual(["g-a"]);
    expect(rewriteLinks(found[0]!.body, found[0]!.path, found[0]!.path, moves)).toEqual({ refused: { dest: "../runbooks/a%2Fb/../odd%23name.md", target: "knowledge/runbooks/odd%23name.md" } });
  });

  it.each([
    ["a `.` at its end", "[s](../../static/.)", "[s](../../../static/)"],
    ["a `..` at its end", "[s](../../static/x/..)", "[s](../../../static/)"],
    ["an encoded `.` at its end", "[s](../../static/%2e)", "[s](../../../static/)"],
  ])("keeps a link to a directory one: %s stays a trailing slash", (_name, text, written) => {
    expect(body(rewriteLinks(`${text}\n`, FROM, TO, MOVES))).toBe(`${written}\n`);
  });
});

describe("rewriteLinks against an oracle written apart from it", () => {
  it("1,000 random moves: every rewrite names the same files as a browser reads them, and changes nothing else", { timeout: 60_000 }, () => {
    const t = run(1000, 1);
    expect(t.misses.slice(0, 1)).toEqual([]);
    expect(t.rewritten).toBeGreaterThan(1500);
    // Refusals are allowed, but they stay rare: here they're the generator's `#` and `?` names.
    expect(t.refused).toBeLessThan(t.cases * 2 * 0.15); // two texts a case
  });

  it("300 random folders moved: the same, and no text refused but for a name no link can write", { timeout: 60_000 }, () => {
    const t = run(300, 1, true);
    expect(t.misses.slice(0, 1)).toEqual([]);
    expect(t.rewritten).toBeGreaterThan(1000);
  });
});

describe("many moves at once: a folder's (package K)", () => {
  const cleanups: (() => void)[] = [];
  afterEach(() => cleanups.splice(0).forEach((c) => c()));
  const EVERYONE: Identity = { mode: "github", login: "alice", teams: new Set(), repoAccess: true, canWrite: true };
  // runbooks/ goes to ops/runbooks/, with db/ in it; old/gone.md stays where it was.
  const R = "knowledge/runbooks";
  const N = "knowledge/ops/runbooks";
  const FOLDER = new Map([R, `${R}/db`, `${R}/a.md`, `${R}/b.md`, `${R}/a.assets`, `${R}/a.assets/x.png`, `${R}/db/c.md`].map((p) => [p, N + p.slice(R.length)]));
  const own = (text: string, at = "a.md") => body(rewriteLinks(text, `${R}/${at}`, `${N}/${at}`, FOLDER));
  const from = (text: string, at = "knowledge/index.md") => body(rewriteLinks(text, at, at, FOLDER));

  it.each([
    ["a sibling that moves too", "[x](b.md)"],
    ["one written with ./", "[x](./b.md#steps)"],
    ["its own attachment", "![x](a.assets/x.png)"],
    ["one below", "[x](db/c.md)"],
    ["the folder below", "[x](db/)"],
    ["its own folder", "[x](.) and [y](./)"],
    ["one written the long way round", "[x](../runbooks/b.md)"],
    ["a redundant climb inside the folder", "[x](db/../b.md?plain=1)"],
  ])("leaves a link that's already right as it's written: %s", (_, text) => {
    expect(own(text)).toBe(text);
    expect(rewriteLinks(text, `${R}/a.md`, `${N}/a.md`, FOLDER)).toEqual({ body: text, rewritten: 0 });
  });

  it.each([
    ["a page that stays", "[x](hidden-or-gone.md)", "[x](../../runbooks/hidden-or-gone.md)"],
    ["one outside", "[x](../services/api.md)", "[x](../../services/api.md)"],
    ["a folder that stays", "[x](img/)", "[x](../../runbooks/img/)"],
    ["root-relative", "[x](/knowledge/runbooks/b.md)", "[x](/knowledge/ops/runbooks/b.md)"],
  ])("rewrites a moved page's link to %s", (_, text, want) => expect(own(text)).toBe(want));

  it.each([
    ["the folder", "[x](runbooks/)", "[x](ops/runbooks/)"],
    ["the folder with no slash", "[x](runbooks)", "[x](ops/runbooks)"],
    ["a folder in it, with a fragment", "[x](runbooks/db/#top)", "[x](ops/runbooks/db/#top)"],
    ["a page's attachments", "[x](runbooks/a.assets/)", "[x](ops/runbooks/a.assets/)"],
    ["root-relative", "[x](/knowledge/runbooks/)", "[x](/knowledge/ops/runbooks/)"],
    ["a page and one that stays", "[x](runbooks/a.md) [y](runbooks/old.md)", "[x](ops/runbooks/a.md) [y](runbooks/old.md)"],
  ])("follows a link from a page that stays to %s", (_, text, want) => expect(from(text)).toBe(want));

  it.each([
    ["with a slash", "[x](../runbooks/#top)", "[x](./#top)"],
    ["without one", "[x](../runbooks)", "[x](../ops)"],
  ])("keeps a moved page's link to its own folder, by the folder's old name %s", (_, text, want) => {
    const renamed = new Map([[R, "knowledge/ops"], [`${R}/a.md`, "knowledge/ops/a.md"]]);
    expect(body(rewriteLinks(text, `${R}/a.md`, "knowledge/ops/a.md", renamed))).toBe(want);
    // And from a page that was already where the folder goes.
    expect(body(rewriteLinks(text, "knowledge/ops/old.md", "knowledge/ops/old.md", renamed))).toBe(want);
  });

  it.each([
    ["one below", "db/c.md", "[x](../../runbooks)", "[x](../../ops)"],
    ["two below", "db/eu/d.md", "[x](../../../runbooks#top)", "[x](../../../ops#top)"],
    ["with a slash", "db/c.md", "[x](../../runbooks/)", "[x](../)"],
  ])("keeps a link to a folder above the page, by its old name: %s", (_, at, text, want) => {
    const renamed = new Map(["", "/db", "/db/eu", "/db/c.md", "/db/eu/d.md"].map((p) => [R + p, `knowledge/ops${p}`]));
    expect(body(rewriteLinks(text, `${R}/${at}`, `knowledge/ops/${at}`, renamed))).toBe(want);
    // And from a page already below where the folder goes, which only links in.
    const there = `knowledge/ops/${at.replace(/[^/]+$/, "old.md")}`;
    expect(body(rewriteLinks(text, there, there, renamed))).toBe(want);
  });

  it("keeps a link's own reading where the folder's old name is inside the new one", () => {
    const into = new Map([["knowledge/a", "knowledge/b/a"], ["knowledge/a/p.md", "knowledge/b/a/p.md"], ["knowledge/a/q.md", "knowledge/b/a/q.md"]]);
    // From knowledge/b/a/, `../a/q.md` still names the moved q.md: left as it is.
    expect(rewriteLinks("[x](../a/q.md)", "knowledge/a/p.md", "knowledge/b/a/p.md", into)).toEqual({ body: "[x](../a/q.md)", rewritten: 0 });
  });

  it("finds the pages that link to a moved folder, and leaves out every page that moves", () => {
    const repo = makeRepo({
      "knowledge/index.md": page({ id: "index", title: "I" }, "[r](runbooks/)\n"),
      "knowledge/other.md": page({ id: "other", title: "O" }, "[r](runbooks/img/)\n"),
      "knowledge/runbooks/a.md": page({ id: "a", title: "A" }, "[b](b.md)\n"),
      "knowledge/runbooks/b.md": page({ id: "b", title: "B" }, "[a](a.md)\n"),
    });
    cleanups.push(repo.cleanup);
    expect(linkingPages(repo, EVERYONE, FOLDER).map((p) => p.id)).toEqual(["index"]);
  });
});
