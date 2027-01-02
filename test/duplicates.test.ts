import { execFile, execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import type { Identity } from "../src/core/acl.js";
import { duplicates, formatDuplicates, sharedText } from "../src/core/duplicates.js";
import { ANYONE } from "../src/core/page-templates.js";
import { loadRepo } from "../src/core/repo.js";
import { type Rng, rng } from "./acl-oracle.js";
import { gitAt, type GitFixture } from "./git-fixture.js";
import { acmeWithOutages } from "./github-down-fixture.js";
import { bestInTurns, NOW, page } from "./helpers.js";

// `docsworth duplicates`: pages that hold largely the same text, and what's known of which is the original.

const roots: string[] = [];
afterAll(() => roots.forEach((r) => rmSync(r, { recursive: true, force: true })));

/** `n` words that no other `name` has: text of its own. */
const own = (name: string, n: number, from = 0) => Array.from({ length: n }, (_, i) => `${name}${from + i}`).join(" ");
/** What a copy shares with its original, `n` words of it. */
const copied = (n: number) => own("copied", n);
/** Of the shorter text, how many of its words the longer has; null where the two aren't listed. */
const share = (a: string, b: string) => sharedText([a, b])[0]?.shared[0] ?? null;

function fresh(): GitFixture {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "docsworth-duplicates-")));
  roots.push(root);
  return gitAt(root);
}
const CONFIG = "format: 1\nknowledge_root: docs\ngithub:\n  org: acme\n";
type Pages = Record<string, [fm: Record<string, unknown>, body: string]>;
const files = (pages: Pages) => Object.fromEntries(Object.entries(pages).map(([path, [fm, body]]) => [`docs/${path}`, page({ id: path.replace(/\W/g, "-"), ...fm }, body)]));
/** A folder of `pages`, by their paths under `docs/`, committed on `day`, or with none, in no commit. */
function folder(pages: Pages, day: string | null = "2026-01-10"): GitFixture {
  const g = fresh();
  g.write({ ".knowledge/config.yaml": CONFIG, CODEOWNERS: "/docs/ @acme/platform\n", ...files(pages) });
  if (day) g.commit(day);
  return g;
}
/** The same in no git repository. */
function plain(pages: Pages): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "docsworth-duplicates-")));
  roots.push(root);
  for (const [path, text] of Object.entries({ ".knowledge/config.yaml": CONFIG, CODEOWNERS: "/docs/ @acme/platform\n", ...files(pages) })) {
    mkdirSync(join(root, path, ".."), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  return root;
}
const report = (root: string, who: Identity = ANYONE) => duplicates(loadRepo(root), who, NOW);
/** Each group by its pages' names. */
const groups = async (g: GitFixture, who?: Identity) => (await report(g.root, who)).groups.map((x) => x.pages.map((p) => p.path.replace(/^docs\/|\.md$/g, "")));

describe("the text two pages share", () => {
  it("is found where one is a copy of the other with changes made since, and how much of each it is", () => {
    const a = `# Restore the ledger\n\n${copied(60)} thirty ${own("copied", 40, 60)}`;
    const b = `# Getting the ledger back\n\n${own("intro", 30)}\n\n- ${copied(60)} ninety ${own("copied", 40, 60)}\n`;
    const [pair] = sharedText([b, a]);
    // "the ledger" isn't eight words, and nor is it beside the text that was copied.
    expect(pair).toMatchObject({ shorter: 1, longer: 0, words: [104, 135], shared: [100, 100] });
    expect(pair!.passage).toBe(copied(60));
  });

  it("is quoted only as both have it: two passages side by side on one page and apart on the other are two", () => {
    const [a, b] = [own("one", 60), own("two", 70)];
    expect(sharedText([`${a} ${b}`, `${b} ${own("between", 20)} ${a}`])[0]).toMatchObject({ shared: [130, 130], passage: b });
  });

  it("is quoted without what one of them has put in it, though the words on each side of that are the same", () => {
    const [a, b] = [own("one", 60), own("two", 50)];
    // The word before the clause is its last too, and then the eight words before it are.
    for (const said of ["ledger", own("said", 9)])
      expect(sharedText([`${a} ${said} ${b}`, `${a} ${said} is down so first stop the ${said} ${b}`])[0]).toMatchObject({ shared: [110 + said.split(" ").length, expect.any(Number)], passage: `${a} ${said}` });
  });

  it("isn't the words two pages on one subject both use", () => {
    const words = "restore the ledger from last night's snapshot then replay the queue and check the balance".split(" ");
    const shuffled = (r: Rng) => Array.from({ length: 300 }, () => words[Math.floor(r() * words.length)]).join(" ");
    expect(share(shuffled(rng(1)), shuffled(rng(2)))).toBeNull();
  });

  it("is at least half of the shorter page", () => {
    expect(share(`${copied(100)} ${own("a", 100)}`, `${copied(100)} ${own("b", 400)}`)).toBe(100);
    expect(share(`${copied(99)} ${own("a", 101)}`, `${copied(99)} ${own("b", 400)}`)).toBeNull();
  });

  it("is fifty words or more: two short pages of a kind aren't copies", () => {
    expect(share(copied(50), copied(50))).toBe(50);
    expect(share(copied(49), copied(49))).toBeNull();
  });

  it("is fifty words that few pages have: a notice that five have doesn't make up the number", () => {
    const pair = (name: string) => `${own("notice", 20)} ${own(`${name}x`, 4)} ${copied(32)} ${own(`${name}y`, 4)}`;
    expect(sharedText([pair("a"), pair("b"), ...["c", "d", "e"].map((n) => `${own("notice", 20)} ${own(n, 60)}`)])).toEqual([]);
  });

  it("doesn't count what more than three pages have, a template's text, unless nearly the whole page is the same", () => {
    const from = (name: string) => `${copied(150)} ${own(name, 50)}`;
    expect(sharedText(["a", "b", "c"].map(from))).toHaveLength(3);
    expect(sharedText(["a", "b", "c", "d"].map(from))).toEqual([]);
    // Two of them share more than the template: that counts, with the template's.
    expect(sharedText([from("a"), from("b"), ...["c", "d"].map((name) => `${copied(150)} ${own("both", 250)} ${own(name, 50)}`)]).map((s) => [s.shorter, s.longer, s.shared[0]])).toEqual([[2, 3, 400]]);
    const whole = (name: string) => `${copied(190)} ${own(name, 10)}`;
    expect(sharedText(["a", "b", "c", "d", "e"].map(whole))).toHaveLength(10);
  });

  it("isn't a notice that a folder's every page has, however short they are: nor does each pair of them take time", () => {
    const pages = (n: number) => Array.from({ length: n }, (_, i) => `${copied(190)} ${own(`p${i}x`, 10)}`);
    expect(sharedText(pages(50))).toHaveLength(1225);
    expect(sharedText(pages(51))).toEqual([]);
    expect(sharedText(pages(3000))).toEqual([]); // four and a half million pairs, each of them 183 runs
  });

  it("is told by its words, however they're marked up, and never by a link's address or a comment", () => {
    const words = copied(80).split(" ");
    const marked = words.map((w, i) => (i % 9 === 0 ? `**${w.toUpperCase()}**` : i % 9 === 4 ? `[${w}](../some/${i}/page.md)` : i % 9 === 7 ? `\n- ${w}` : w)).join(" ");
    expect(share(marked, copied(80))).toBe(80);
    // What's quoted has no address of one page's, which the other may not have.
    expect(sharedText([marked, copied(80)])[0]!.passage.toLowerCase().match(/\w+/g)!.join(" ")).toBe(copied(80));
    const round = own("part", 80).split(" ").map((p) => `[x](../${p}_(${p}).md)`).join(" ");
    expect(share(`${own("a", 90)} ${round}`, `${own("b", 90)} ${round}`)).toBeNull();
    const link = `[x](https://example.com/${own("part", 80).replaceAll(" ", "/")})`;
    expect(share(`${own("a", 60)} ${link}`, `${own("b", 60)} ${link}`)).toBeNull();
    const bare = `https://example.com/${own("part", 80).replaceAll(" ", "/")}`;
    expect(share(`${own("a", 60)} ${bare}`, `${own("b", 60)} ${bare}`)).toBeNull();
    const defined = own("part", 80).split(" ").map((p) => `[k]: ../${p}/${p}.md`).join("\n");
    expect(share(`${own("a", 60)}\n\n${defined}`, `${own("b", 60)}\n\n${defined}`)).toBeNull();
    const unused = own("part", 80).split(" ").map((p) => `<!-- ## ${p}\n${p} -->`).join("\n");
    expect(share(`${own("a", 60)}\n${unused}`, `${own("b", 60)}\n${unused}`)).toBeNull();
    // Shown as code, or never closed, it's no comment.
    const shown = `Write \`<!--\` first ${copied(80)} then \`A --> B\``;
    expect(share(`${shown} ${own("a", 20)}`, `${shown} ${own("b", 20)}`)).toBe(85);
    expect(share(`<!-- never closed ${copied(80)}`, copied(80))).toBe(80);
  });

  it("isn't the places where names were hidden, and doesn't run on over one", () => {
    const hidden = (name: string) => Array.from({ length: 100 }, (_, i) => `${name}${i} [restricted page] [restricted page] [restricted page] [restricted page]`).join(" ");
    expect(share(hidden("a"), hidden("b"))).toBeNull();
    const cut = (every: number) => copied(200).split(" ").map((w, i) => (i % every === every - 1 ? `${w} [restricted page]` : w)).join(" ");
    expect(share(cut(8), copied(200))).toBe(200);
    expect(sharedText([cut(8), copied(200)])[0]!.passage).toBe(own("copied", 8));
    // Hidden on both, what stands beside it on one isn't said to be on the other.
    for (const [a, b] of [[`Alpha [restricted page] ${copied(60)}`, `Beta [restricted page] ${copied(60)}`], [`${copied(60)} [restricted page] alpha`, `${copied(60)} [restricted page] beta`]])
      expect(sharedText([a!, b!])[0]).toMatchObject({ shared: [60, 60], passage: copied(60) });
    expect(share(cut(7), copied(200))).toBeNull();
    for (const beside of ["https://example.com/[restricted page]", "[](a[restricted page]", "[k]: a[restricted page]", "<!-- [restricted page] -->"]) {
      const at = (every: number) => copied(200).split(" ").map((w, i) => (i % every === every - 1 ? `${w}\n${beside}` : w)).join("\n");
      expect(share(at(7), copied(200)), beside).toBeNull();
    }
  });

  it("takes time in step with the text, for a page made to be slow", () => {
    const n = 200_000;
    const prose = own("w", n / 8);
    for (const slow of ["](".repeat(n / 2), "](a(".repeat(n / 4), `](${"(".repeat(n)}`, "<!--\n".repeat(n / 5), "<!---->\n".repeat(n / 8), "[restricted page]".repeat(n / 17), "a ".repeat(n / 2)]) {
      const [took, plain] = bestInTurns((text) => sharedText([text, `${text} b`]), [slow, prose]);
      expect(took, slow.slice(0, 20)).toBeLessThan(Math.max(500, 10 * plain));
    }
  });
});

describe("the report", () => {
  it("says what's known of which page is the original, and picks none", async () => {
    const g = folder({ "old/restore.md": [{ title: "Restore", last_verified: " 2026-03-01 " }, copied(100)] }, "2026-06-01");
    g.write({ ...files({ "new.md": [{ title: "Get it back", sources: [{ repo: "acme/ledger", path: "restore.sh", commit: "a".repeat(40) }] }, `${copied(100)} ${own("new", 20)}`], "draft.md": [{ status: "draft" }, copied(90)], "alone.md": [{}, own("alone", 100)] }) });
    g.commit("2026-02-01"); // its machine's clock is behind: it came later all the same
    const r = await report(g.root);
    expect(r.compared).toBe(4);
    expect(r.groups).toHaveLength(1);
    const [group] = r.groups;
    expect(group!.first).toBe("docs/old/restore.md");
    expect(group!.pages).toEqual([
      { id: "draft-md", title: "A page", path: "docs/draft.md", owner_team: "platform", status: "draft", verified: null, due: null, overdue: false, citable: false, sources: 0, added: "2026-02-01" },
      { id: "new-md", title: "Get it back", path: "docs/new.md", owner_team: "platform", status: "canonical", verified: "2026-10-15", due: "2027-01-13", overdue: false, citable: true, sources: 1, added: "2026-02-01" },
      { id: "old-restore-md", title: "Restore", path: "docs/old/restore.md", owner_team: "platform", status: "canonical", verified: "2026-03-01", due: "2026-05-30", overdue: true, citable: false, sources: 0, added: "2026-06-01" },
    ]);
    expect(group!.shared.map((s) => [s.page, s.words, s.of, s.with, s.with_words, s.with_of])).toEqual([
      ["docs/draft.md", 90, 90, "docs/new.md", 90, 120],
      ["docs/draft.md", 90, 90, "docs/old/restore.md", 90, 100],
      ["docs/old/restore.md", 100, 100, "docs/new.md", 100, 120],
    ].sort((a, b) => Number(b[1]) - Number(a[1])));
    expect(formatDuplicates(r)).toBe(
      [
        "1. 100% of docs/old/restore.md (100 of its 100 words) is on docs/new.md too, and is 83% of it",
        "   100% of docs/draft.md (90 of its 90 words) is on docs/new.md too, and is 75% of it",
        "   docs/draft.md        @platform  draft; added 2026-02-01",
        "   docs/new.md          @platform  canonical, verified 2026-10-15; names 1 source file; added 2026-02-01",
        "   docs/old/restore.md  @platform  canonical, verified 2026-03-01, overdue since 2026-05-30; added 2026-06-01, first",
        `   In both, as docs/old/restore.md has it: "${copied(100).slice(0, 200).replace(/\s\S*$/, "")}\u2026"`,
        "",
        "1 group, 3 pages of 4 compared. To see how two differ: git diff --no-index --word-diff <one> <other>",
        "Where one replaces the other, add the other's id to `supersedes` on the page that stays, and set `status: deprecated` on the other. Nothing was changed.",
      ].join("\n"),
    );
  });

  it("quotes a text with no spaces up to its limit, and never half a character", async () => {
    const text = `\u624b\u9806 ${String.fromCodePoint(...Array.from({ length: 300 }, (_, i) => 0x20000 + i))}`;
    const { groups: [group] } = await report(folder({ "a.md": [{}, text], "b.md": [{}, text] }).root);
    expect(group!.shared[0]!.passage).toBe(`${text.slice(0, 199)}\u2026`);
  });

  it("leaves out a retired page, and two where one says it replaces the other", async () => {
    const pair = (a: Record<string, unknown>, b: Record<string, unknown> = {}) => folder({ "a.md": [a, copied(100)], "b.md": [b, copied(100)] });
    expect(await groups(pair({}))).toEqual([["a", "b"]]);
    expect(await groups(pair({ status: "deprecated" }))).toEqual([]);
    expect(await groups(pair({ supersedes: ["b-md"] }))).toEqual([]);
    expect(await groups(pair({}, { supersedes: ["a-md"] }))).toEqual([]);
    expect(await groups(pair({ supersedes: ["another"] }))).toEqual([["a", "b"]]);
    expect(formatDuplicates(await report(pair({ status: "deprecated" }).root))).toBe("No two pages hold largely the same text (1 page compared).");
  });

  it("follows a page that moved, twice, back to where it came in", async () => {
    const g = folder({ "a.md": [{}, `${copied(100)} ${own("a", 60)}`] }, "2026-01-10");
    g.write(files({ "b.md": [{}, `${copied(100)} ${own("b", 60)}`] }));
    g.commit("2026-02-10");
    for (const [from, to, day] of [["a", "moved/c", "2026-03-10"], ["moved/c", "d", "2026-04-10"]]) {
      const text = readFileSync(join(g.root, `docs/${from}.md`), "utf8");
      g.remove(`docs/${from}.md`);
      g.write({ [`docs/${to}.md`]: `${text}\nMoved.\n` });
      g.commit(day!);
    }
    // Where it was is another page's now.
    g.write(files({ "a.md": [{}, own("another", 100)] }));
    g.commit("2026-05-10");
    const { groups: [group] } = await report(g.root);
    expect(group!.pages.map((p) => [p.path, p.added])).toEqual([["docs/b.md", "2026-02-10"], ["docs/d.md", "2026-01-10"]]);
    expect(group!.first).toBe("docs/d.md");
  });

  it("goes by when each came onto the branch: a page written first and merged later came second", async () => {
    const g = folder({ "other.md": [{}, own("other", 60)] }, "2026-01-01");
    const merge = (day: string) => g.git(["merge", "-q", "--no-ff", "-m", "m", "work"], { GIT_AUTHOR_DATE: `${day}T12:00:00Z`, GIT_COMMITTER_DATE: `${day}T12:00:00Z`, GIT_AUTHOR_NAME: "T", GIT_COMMITTER_NAME: "T" });
    g.git(["checkout", "-q", "-b", "work"]);
    g.write(files({ "a.md": [{}, copied(100)] }));
    g.commit("2026-01-10");
    g.git(["checkout", "-q", "main"]);
    g.write(files({ "b.md": [{}, copied(100)] }));
    g.commit("2026-02-10");
    merge("2026-03-10");
    expect((await report(g.root)).groups[0]).toMatchObject({ first: "docs/b.md", pages: [{ added: "2026-03-10" }, { added: "2026-02-10" }] });
  });

  it("says when it can't tell which came first: one commit, none, a shallow clone, or no git", async () => {
    const pages: Pages = { "a.md": [{}, copied(100)], "b.md": [{}, copied(100)] };
    const why = async (root: string) => {
      const r = await report(root);
      expect(r.groups[0]!.first).toBeNull();
      expect(formatDuplicates(r)).toContain(`   Which came first can't be told: ${r.groups[0]!.first_why}.\n`);
      return r.groups[0]!.first_why;
    };
    const g = folder(pages);
    expect(await why(g.root)).toBe("one commit added them");
    const three = folder(pages);
    three.write(files({ "c.md": [{}, copied(100)] }));
    expect(await why(three.root)).toBe("one commit added the oldest of them");
    g.write(files({ "c.md": [{}, own("c", 60)] }));
    g.commit("2026-02-10");
    const shallow = realpathSync(mkdtempSync(join(tmpdir(), "docsworth-duplicates-")));
    roots.push(shallow);
    g.git(["clone", "-q", "--depth", "1", `file://${g.root}`, join(shallow, "clone")]);
    expect(await why(join(shallow, "clone"))).toMatch(/^this is a shallow clone/);
    const none = folder({ "c.md": [{}, own("c", 60)] });
    none.write(files(pages));
    expect(await why(none.root)).toBe("none is committed yet");
    // One committed page came before one that isn't.
    none.git(["add", "docs/b.md"]);
    none.git(["commit", "-qm", "b"], { GIT_AUTHOR_NAME: "T", GIT_COMMITTER_NAME: "T" });
    expect((await report(none.root)).groups[0]!.first).toBe("docs/b.md");
    expect(formatDuplicates(await report(none.root))).toContain("docs/a.md  @platform  canonical, verified 2026-10-15; not committed yet\n");
    // Another page had its name once, or moved away from it.
    const again = folder({ "a.md": [{}, own("old", 100)], "x.md": [{}, own("older", 100)] }, "2026-01-10");
    again.write(files({ "b.md": [{}, copied(100)] }));
    again.commit("2026-02-10");
    again.remove("docs/a.md", "docs/x.md");
    again.write(files({ "y.md": [{ id: "x-md" }, own("older", 100)] }));
    again.commit("2026-03-10");
    again.write(files({ "a.md": [{}, copied(100)], "x.md": [{}, copied(100)] }));
    expect((await report(again.root)).groups[0]).toMatchObject({ first: "docs/b.md", pages: [{ added: null }, { added: "2026-02-10" }, { added: null }] });
    expect(await why(plain(pages))).toBe("the served folder isn't a git checkout with commits");
  });
});

describe("a page its reader can't see", () => {
  const security: Identity = { ...ANYONE, teams: new Set(["security"]) };

  it("is in no group, no count and no quote, and is there for someone on its team", async () => {
    const g = folder({
      "a.md": [{ title: "Rotate, see [keys](vault/keys.md)" }, `${own("lead", 10)} [the keys](vault/keys.md) ${copied(100)}`],
      "b.md": [{}, `${own("other", 10)} [the keys](vault/keys.md) ${copied(100)}`],
      "vault/keys.md": [{ acl: "security" }, copied(100)],
    });
    const r = await report(g.root);
    expect(r).toMatchObject({ compared: 2, groups: [{ pages: [{ path: "docs/a.md", title: "Rotate, see [restricted page]" }, { path: "docs/b.md" }] }] });
    expect(JSON.stringify(r)).not.toMatch(/keys/);
    expect(await groups(g, security)).toEqual([["a", "b", "vault/keys"]]);
  });

  it("doesn't make text a template's by having it too", async () => {
    const pages: Pages = Object.fromEntries(["a", "b", "c"].map((n) => [`${n}.md`, [{}, `${copied(150)} ${own(n, 50)}`]]));
    const g = folder({ ...pages, "vault/d.md": [{ acl: "security" }, `${copied(150)} ${own("d", 50)}`] });
    expect(await groups(g)).toEqual([["a", "b", "c"]]);
    expect(await groups(g, security)).toEqual([]);
  });

  it("changes nothing in any report: random folders, with the hidden pages and without them", async () => {
    let grouped = 0;
    for (let seed = 1; seed <= 40; seed++) {
      const r = rng(seed);
      const pick = (n: number) => Math.floor(r() * n);
      const texts = Array.from({ length: 4 }, (_, i) => own(`t${i}x`, 60 + pick(80)));
      const [open, hidden]: [Pages, Pages] = [{}, {}];
      for (let i = 0; i < 12; i++) {
        const body = `${own(`p${i}x`, pick(60))}\n\n${texts[pick(4)]}\n\n${r() < 0.4 ? texts[pick(4)] : own(`q${i}x`, pick(60))}`;
        r() < 0.35 ? (hidden[`vault/p${i}.md`] = [{ acl: "security" }, body]) : (open[`p${i}.md`] = [{}, body]);
      }
      const [seen, alone] = [await report(plain({ ...open, ...hidden })), await report(plain(open))];
      expect(seen, `seed ${seed}`).toEqual(alone);
      if (seen.groups.length && Object.keys(hidden).length) grouped++;
    }
    expect(grouped).toBeGreaterThan(20);
  });
});

describe("the command", () => {
  /** The CLI on acme, with two copies of a page of each kind put in, for the GitHub that `w` is. */
  async function run(env: Record<string, string>, how?: (w: ReturnType<typeof acmeWithOutages>) => void, args: string[] = [], asOf = "2026-11-02") {
    const w = acmeWithOutages([]);
    const home = mkdtempSync(join(tmpdir(), "docsworth-duplicates-"));
    try {
      const write = (path: string, fm: Record<string, unknown>) => {
        mkdirSync(join(w.root, "knowledge", path, ".."), { recursive: true });
        writeFileSync(join(w.root, "knowledge", path), page(fm, copied(100)));
      };
      write("guides/copy-a.md", { id: "copy-a" });
      write("guides/copy-b.md", { id: "copy-b" });
      write("security/copy-c.md", { id: "copy-c", acl: "security", owner_team: "security" });
      const api = await w.gh.listen();
      how?.(w);
      return await new Promise<{ code: number; out: string; err: string }>((done) =>
        execFile(process.execPath, ["--import", "tsx", "src/cli.ts", "--as-of", asOf, "duplicates", w.root, ...args], { env: { PATH: process.env.PATH ?? "", HOME: home, XDG_STATE_HOME: home, XDG_CONFIG_HOME: home, DOCSWORTH_NO_GH_CLI: "1", DOCSWORTH_GITHUB_API_URL: api, ...env } }, (e, out, err) =>
          done({ code: (e as { code?: number } | null)?.code ?? 0, out, err }),
        ),
      );
    } finally {
      await w.cleanup();
      rmSync(home, { recursive: true, force: true });
    }
  }
  const found = (json: string) => (JSON.parse(json) as { groups: { pages: { id: string }[] }[] }).groups.map((g) => g.pages.map((p) => p.id));

  it("answers who GitHub says is asking: a team's copies only to its own", async () => {
    const [alice, bob] = await Promise.all(["alice", "bob"].map((token) => run({ GITHUB_TOKEN: token }, undefined, ["--json"])));
    expect(alice).toMatchObject({ code: 0, err: "" });
    expect(bob).toMatchObject({ code: 0, err: "" });
    expect([found(alice!.out), found(bob!.out)]).toEqual([[["copy-a", "copy-b", "copy-c"]], [["copy-a", "copy-b"]]]);
    expect(bob!.out).toContain('"compared": 22,');
  }, 60_000);

  it("counts none but theirs in what it says of pages verified after --as-of", async () => {
    const [alice, bob] = await Promise.all(["alice", "bob"].map((token) => run({ GITHUB_TOKEN: token }, undefined, [], "2026-10-14")));
    const said = (r: typeof alice) => Number(/^docsworth: (\d+) pages were verified after 2026-10-14, /.exec(r!.err)?.[1]);
    const open = execFileSync("grep", ["-rL", "^acl: security", "examples/acme/knowledge"], { encoding: "utf8" }).split("\n").filter(Boolean);
    const later = open.filter((f) => /^status: canonical$/m.test(readFileSync(f, "utf8")) && (/^last_verified: "?([\d-]+)/m.exec(readFileSync(f, "utf8"))?.[1] ?? "") > "2026-10-14").length;
    expect(said(bob)).toBe(later + 2); // and the two copies
    expect(said(alice)).toBeGreaterThan(said(bob));
    expect(bob!.out).toMatch(/copy-a\.md +@platform +canonical, verified since, on 2026-10-15\n/);
  }, 60_000);

  it("compares the pages everyone can see where GitHub can't be asked, says so, and refuses where GitHub does", async () => {
    const [none, down, no] = await Promise.all([run({}), run({ GITHUB_TOKEN: "bob" }, (w) => w.gh.down(503)), run({ GITHUB_TOKEN: "bob" }, (w) => w.gh.down(404))]);
    expect(none.err).toBe("docsworth: only the pages everyone can see were compared: there's no GitHub token (set GITHUB_TOKEN or run `gh auth login`)\n");
    expect(down.err).toMatch(/^docsworth: only the pages everyone can see were compared: could not resolve identity from GitHub/m);
    for (const r of [none, down]) {
      expect(r.code).toBe(0);
      expect(r.out).toMatch(/^1\. 100% of knowledge\/guides\/copy-a\.md \(100 of its 100 words\) is on knowledge\/guides\/copy-b\.md too, and is 100% of it\n/);
      expect(r.out + r.err).not.toMatch(/copy-c|security/);
    }
    expect(no.code).not.toBe(0);
    expect(no.err).toMatch(/^docsworth: (?!only the pages).*404/);
    expect(no.out).toBe("");
  }, 60_000);
});
