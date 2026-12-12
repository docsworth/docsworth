import { afterEach, describe, expect, it } from "vitest";
import type { Identity } from "../src/core/acl.js";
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
    expect(linkingPages(repo, platform, moves, moved).map((p) => p.id).sort()).toEqual(["g-a", "g-b", "g-c"]);
    expect(linkingPages(repo, { ...platform, teams: new Set(["platform", "security"]) }, moves, moved).map((p) => p.id).sort()).toEqual(["g-a", "g-b", "g-c", "g-hidden"]);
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
    const found = linkingPages(repo, platform, moves, moved);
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
    const found = linkingPages(repo, platform, moves, moved);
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
});
