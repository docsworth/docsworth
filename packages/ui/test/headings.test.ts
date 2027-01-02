import type { Node } from "commonmark";
import { describe, expect, it } from "vitest";
import { parseGfm } from "../../../src/core/gfm.js";
import { regroupAdmonitions } from "../src/admonitions.js";
import { assignHeadingIds, explicitId, firstHeadingText, fragmentOf, hashFor, hashTarget, isHeadingId, pageSlugger, titleLine } from "../src/headings.js";

// The page view's and the edit screen's readings of a page's opening heading were regexes that
// backtracked: the page view's cubically (51 s on a 4 KB first line), the edit screen's
// quadratically (0.6 s at 16 KB, on every render). These are those regexes, kept as the oracle
// the linear readings must agree with on short lines, where their cost doesn't matter.
const PAGE_TITLE = /^\s*#[ \t]+(.+?)[ \t]*#*[ \t]*(?:\r?\n|$)/;
const EDIT_HEADING = /^(?:[ \t]*\r?\n)*[ ]{0,3}#[ \t]+(.+?)(?:[ \t]+#+)?[ \t]*(?:\r?\n|$)/;

// mulberry32, as the fuzzers.
function random(seed: number) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
/** Short lines over the characters the regexes treat specially, and some that look alike. */
function lines(seed: number, count: number): string[] {
  const rand = random(seed);
  const alphabet = ["#", "#", "#", " ", " ", " ", "\t", "\r", "\n", "\v", "\f", "a", "a", "b", "\u00a0", "\ufeff", "\u2028", "\u2029", "\u3000"];
  return Array.from({ length: count }, () => {
    let s = "";
    for (let i = 0, n = Math.floor(rand() * 13); i < n; i++) s += alphabet[Math.floor(rand() * alphabet.length)];
    return s;
  });
}

describe("titleLine: the page view's opening heading", () => {
  it("decides as the old regex did on 20,000 short pages, for each title", () => {
    const titles = ["", "#", " ", "a", "a b", "a #", "ab"];
    for (const content of lines(1, 20_000)) {
      const old = PAGE_TITLE.exec(content);
      // And the line's own text, so a reading that cut it elsewhere can't hide behind the titles.
      for (const title of [...titles, old?.[1] ?? "zz"]) {
        const want = old && old[1]!.trim() === title.trim() ? old[0] : null;
        expect(titleLine(content, title), JSON.stringify({ content, title })).toBe(want);
      }
    }
  });

  it.each([
    ["# Deploy\n\nText.", "Deploy", "# Deploy\n"],
    ["\n\n  # Deploy ##  \r\nText.", "Deploy", "\n\n  # Deploy ##  \r\n"],
    ["# Using C#\n", "Using C", "# Using C#\n"],
    ["# ##", "#", "# ##"],
    ["#   \n", "", "#   \n"],
    ["# Deploy\rText", "Deploy", null],
    ["# Deploy\u2028Text", "Deploy", null],
    ["# Deploy\u2028", "Deploy", null],
    ["# Deploy\u2029", "Deploy", null],
    ["# Other\n", "Deploy", null],
    ["#Deploy\n", "Deploy", null],
  ])("%j with title %j drops %j", (content, title, want) => {
    expect(titleLine(content, title)).toBe(want);
    const old = PAGE_TITLE.exec(content);
    expect(old && old[1]!.trim() === title.trim() ? old[0] : null).toBe(want);
  });

  it.each([
    ["# DB\\_failover\n\nText.", "DB_failover", "# DB\\_failover\n"],
    ["# \\!\\[Runbook\\]\\(x\\) \\<service\\> \\\\ ##\n", "![Runbook](x) <service> \\", "# \\!\\[Runbook\\]\\(x\\) \\<service\\> \\\\ ##\n"],
    ["# DB\\_failover\n", "DB\\_failover", "# DB\\_failover\n"], // the title as it's written, as before
    ["# a\\b\n", "ab", null], // before a letter, a backslash is one
    ["# DB\\_failover\n", "DB failover", null],
  ])("%j, with a title %j in Markdown's escapes, drops %j", (content, title, want) => {
    expect(titleLine(content, title)).toBe(want);
  });
});

describe("firstHeadingText: the edit screen's opening heading", () => {
  it("reads as the old regex did on 20,000 short pages", () => {
    for (const content of lines(2, 20_000)) expect(firstHeadingText(content), JSON.stringify(content)).toBe(EDIT_HEADING.exec(content)?.[1] ?? null);
  });

  it.each([
    ["# Deploy\n", "Deploy"],
    ["\n \t\n   # Deploy ## \n", "Deploy"],
    ["    # Indented code\n", null],
    ["\t# Tab\n", null],
    ["# Using C#\n", "Using C#"],
    ["# ##", "##"],
    ["#  \n", " "],
    ["# a\rb", null],
    ["# a\u2028b", null],
    ["# a\u2029b", null],
  ])("%j reads %j", (content, want) => {
    expect(firstHeadingText(content)).toBe(want);
    expect(EDIT_HEADING.exec(content)?.[1] ?? null).toBe(want);
  });
});

// The edit screen read its first heading on every render: 0.6 s at 16 KB of spaces, about 10 s
// at 64 KB. Held against prose of the same size. (The page view's reading, cubic, is held at
// 2,000 spaces through PageView in components.test.tsx; at 64 KB it would never finish.)
describe("firstHeadingText: input size", () => {
  /**
   * The best of up to three reads of each, taken in turns (hostile, benign, hostile, …), so a
   * stretch of load falls on both; the rounds stop once both have had one under 50 ms.
   */
  const best = (hostile: () => unknown, benign: () => unknown): [number, number] => {
    const ms: [number, number] = [Infinity, Infinity];
    for (let i = 0; i < 3 && Math.max(...ms) >= 50; i++) {
      for (const k of [0, 1] as const) {
        const t0 = performance.now();
        (k === 0 ? hostile : benign)();
        ms[k] = Math.min(ms[k], performance.now() - t0);
      }
    }
    return ms;
  };
  it.each([
    ["spaces", `# a${" ".repeat(64 * 1024)}b\n`],
    ["tabs, then a closing #", `# a${"\t".repeat(64 * 1024)}b #x\n`],
    ["blank lines", `${" \t\n".repeat(16 * 1024)}# a\n`],
  ])("%s, at 64 KB: under 250 ms, or within 10× of prose", { timeout: 120_000 }, (what, content) => {
    const prose = `# ${"word ".repeat(content.length / 5)}\n`;
    const [hostile, benign] = best(() => firstHeadingText(content), () => firstHeadingText(prose));
    expect(hostile, `${what}: ${Math.round(hostile)} ms against ${Math.round(benign)} ms`).toBeLessThan(Math.max(250, 10 * benign));
  });
});

describe("fragments: one reading, one writer", () => {
  it.each([
    ["setup", "setup"],
    ["gr%C3%B6%C3%9Fe", "größe"],
    ["%E8%A8%AD%E5%AE%9A", "設定"],
    ["top", "top"],
    ["a_b-1", "a_b-1"],
    ["t=AAAA", null],
    ["a#b", null],
    ["a%25ZZ", null],
    ["%C3", null],
    ["", null],
    ["a b", null],
    ["a.b", null],
    ["%F0%9F%98%80", "😀"],
    ["%ED%A0%80", null],
    ["a".repeat(512), "a".repeat(512)],
    ["a".repeat(513), null],
    // The caller takes the `#` off: `##x` is no link to `#x`.
    ["#setup", null],
  ])("fragmentOf(%j) is %j", (raw, want) => {
    expect(fragmentOf(raw)).toBe(want);
  });

  it("writes only fragments it would read back, encoded", () => {
    expect(hashFor("größe")).toBe("#gr%C3%B6%C3%9Fe");
    expect(hashFor("setup")).toBe("#setup");
    expect(hashFor("t=x")).toBeNull();
    expect(hashFor("a\uD800")).toBeNull();
    expect(hashFor("")).toBeNull();
    for (const x of ["setup", "größe", "設定", "a_b-1", "Ⓐ"]) expect(fragmentOf(hashFor(x)!.slice(1))).toBe(x);
  });
});

/** A heading's text as the pass reads it: text and code, a soft break as a line end. */
function textOf(heading: Node): string {
  let out = "";
  const w = heading.walker();
  for (let e = w.next(); e; e = w.next()) {
    if (!e.entering) continue;
    if (e.node.type === "text" || e.node.type === "code") out += e.node.literal ?? "";
    else if (e.node.type === "softbreak") out += "\n";
  }
  return out;
}

/** Each heading of `md`, in order, as [level, its text once the pass has run, its id or null]. */
function headingsOf(md: string, opts: { before?: string; slug?: (text: string) => string } = {}): [number, string, string | null][] {
  const doc = parseGfm(md);
  regroupAdmonitions(doc, md);
  const ids = assignHeadingIds(doc, { before: opts.before === undefined ? undefined : parseGfm(opts.before), slug: opts.slug });
  const out: [number, string, string | null][] = [];
  const w = doc.walker();
  for (let e = w.next(); e; e = w.next()) if (e.entering && e.node.type === "heading") out.push([e.node.level, textOf(e.node), ids.get(e.node) ?? null]);
  return out;
}
const idsOf = (md: string, opts?: Parameters<typeof headingsOf>[1]) => headingsOf(md, opts).map((h) => h[2]);

// Docusaurus 3's ids: each heading's text (mdast-util-to-string's: text, code, link text and
// image alt) through github-slugger 1.5.0, lowercased, one slugger per page, so a repeat gets
// `-1`, `-2`. An h1 gets no id, but its slug is counted.
describe("heading ids: slugs, as Docusaurus makes them", () => {
  it.each([
    ["punctuation and case", "## Hello, World!", "hello-world"],
    ["Latin-1", "## Größe", "größe"],
    ["Greek", "## Αλφα Βήτα", "αλφα-βήτα"],
    ["CJK", "## 設定 ガイド", "設定-ガイド"],
    ["Arabic, with its marks", "## مَرْحَبًا", "مَرْحَبًا"],
    ["an emoji, removed", "## \u{1f389} Launch", "-launch"],
    ["a circled letter, kept", "## Ⓐ plan", "ⓐ-plan"],
    ["a code span", "## Run `npm test`", "run-npm-test"],
    ["emphasis", "## *Very* **bold** move", "very-bold-move"],
    ["a link's text", "## See [the ADR](x.md)", "see-the-adr"],
    ["an image's alt", "## ![logo](x.png) Brand", "logo-brand"],
    ["kbd: raw HTML adds nothing, its text counts", "## Press <kbd>Ctrl</kbd>+<kbd>C</kbd>", "press-ctrlc"],
    ["entities", "## Caf&eacute; &amp; bar", "café--bar"],
    ["escapes", "## a\\*b\\*", "ab"],
    ["a setext heading, across lines", "Line one\nline two\n---", "line-oneline-two"],
  ])("%s", (_what, md, id) => {
    expect(idsOf(md)).toEqual([id]);
  });

  it("gives headings in lists, quotes and boxes ids, and counts none of a box's title", () => {
    expect(idsOf("- ## In a list\n\n> ## In a quote\n\n:::note\n## In a box\n:::")).toEqual(["in-a-list", "in-a-quote", "in-a-box"]);
    expect(idsOf(":::note[Setup]\nx\n:::\n\n## Setup")).toEqual(["setup"]);
  });

  it("numbers repeats as github-slugger does", () => {
    expect(idsOf("## a\n## a\n## a-1")).toEqual(["a", "a-1", "a-1-1"]);
    // An empty slug is no id, as Docusaurus renders it; it's still counted.
    expect(idsOf("## !!!\n## !!!")).toEqual([null, "-1"]);
  });

  it("counts `__proto__` as any other slug (the slugger's own map has no prototype)", () => {
    const seen: string[] = [];
    const real = pageSlugger();
    const slug = (text: string) => (seen.push(text), real(text));
    expect(idsOf("## `__proto__`\n## `__proto__`", { slug })).toEqual(["__proto__", "__proto__-1"]);
    expect(seen).toEqual(["__proto__", "__proto__"]);
  });

  it("gives no id to a slug outside the alphabet, or over 512 code units, and counts it", () => {
    // github-slugger keeps a lone surrogate, and page text can hold one.
    expect(() => idsOf("## a\uD800")).not.toThrow();
    expect(idsOf("## a\uD800\n## a\uD800")).toEqual([null, null]);
    expect(idsOf(`## ${"a".repeat(512)}`)).toEqual(["a".repeat(512)]);
    expect(idsOf(`## ${"a".repeat(513)}\n## ${"a".repeat(513)}`)).toEqual([null, null]);
    // A slugger that returns something no heading may have: no id, whatever it returned.
    expect(idsOf("## a\n## b", { slug: (t) => (t === "a" ? "x=y" : t) })).toEqual([null, "b"]);
  });
});

describe("heading ids: an explicit `{#id}`, as Docusaurus reads it", () => {
  it.each([
    ["`{#setup}`", "## Set it up {#setup}", "Set it up", "setup"],
    ["an id commonmark.js splits at `_`", "## API keys {#api_keys}", "API keys", "api_keys"],
    ["escaped braces, as MDX needs them", "## Set it up \\{#setup\\}", "Set it up", "setup"],
    ["an escape inside", "## a {#a\\_b}", "a", "a_b"],
    ["an entity inside", "## Café {#caf&eacute;}", "Café", "café"],
    ["after emphasis, whose text node goes", "## *a* {#b}", "a", "b"],
    ["in a link, which goes with it", "## x [{#a}](b.md)", "x", "a"],
    ["a setext heading's last line", "Foo\n\\{#a\\}\n---", "Foo", "a"],
    ["spaces around it, trimmed as Docusaurus 3.10 does", "## A {# setup\u3000}", "A", "setup"],
  ])("%s: cut from the text, used as written", (_what, md, text, id) => {
    expect(headingsOf(md)).toEqual([[2, text, id]]);
  });

  it("isn't counted: a later heading of the same text gets the same id", () => {
    expect(idsOf("## Setup {#setup}\n## Setup")).toEqual(["setup", "setup"]);
  });

  it.each([
    ["a `.`", "## A {#a.b}"],
    ["a quote", '## A {#a"b}'],
    ["a leading `}`", "## A {#}x}"],
    ["a leading `{#`", "## A {#{#a}"],
    ["a lone surrogate", "## A {#\uD800}"],
    ["a space", "## A {#b c}"],
  ])("cuts an id outside the alphabet, and gives none: %s", (_what, md) => {
    expect(headingsOf(md)).toEqual([[2, "A", null]]);
  });

  it("counts none of an id it cut", () => {
    expect(idsOf("## Foo {#b c}\n## Foo B C")).toEqual([null, "foo-b-c"]);
  });

  it.each([
    ["across a soft break", "Foo {#a\nb}\n---"],
    ["across U+2028, which the regex's `.` doesn't cross", "## a {#b\u2028c}"],
    ["not at the end", "## a {#b} c"],
    ["empty", "## a {#}"],
    ["blank", "## a {# }"],
  ])("isn't an id %s", (_what, md) => {
    const [[, text, id]] = headingsOf(md) as [[number, string, string | null]];
    expect(text).toBe(textOf(parseGfm(md).firstChild!));
    // The whole text, slugged.
    const slug = pageSlugger()(text);
    expect(id).toBe(isHeadingId(slug) ? slug : null);
  });

  // Docusaurus's regex, the oracle for the linear scan: `\s*` unanchored backtracks
  // quadratically on a long run of whitespace before `{#`. Docusaurus 3.10 trims what it finds,
  // and takes a blank id for none.
  const DOCUSAURUS = /\s*\{#(?<id>(?:.(?!\{#|\}))*.)\}$/;
  it("finds the id Docusaurus's regex finds, where it finds it: 20,000 short texts", () => {
    const rand = random(11);
    const alphabet = ["{", "{", "#", "#", "}", "}", "a", "_", " ", "\t", "\n", "\r", "\v", "\f", "\u00a0", "\u2003", "\u3000", "\ufeff", "\u2028", "\u2029"];
    for (let i = 0; i < 20_000; i++) {
      let s = "";
      for (let j = 0, n = Math.floor(rand() * 12); j < n; j++) s += alphabet[Math.floor(rand() * alphabet.length)];
      const m = DOCUSAURUS.exec(s);
      const id = m?.groups?.id?.trim();
      expect(explicitId(s), JSON.stringify(s)).toEqual(m && id ? { id, index: m.index } : null);
    }
  });
});

describe("heading ids: an h1, and the title line the page view drops", () => {
  it("counts an h1's slug, and gives it no id", () => {
    expect(headingsOf("# Docker\n\n## Docker")).toEqual([
      [1, "Docker", null],
      [2, "Docker", "docker-1"],
    ]);
    expect(headingsOf("# Title {#t}")).toEqual([[1, "Title", null]]);
  });

  it("counts the dropped title line's slug first", () => {
    expect(idsOf("## Docker", { before: "# Docker\n" })).toEqual(["docker-1"]);
    expect(idsOf("## Docker", { before: "" })).toEqual(["docker"]);
  });
});

describe("heading ids: input size", () => {
  // Only the pass is timed, not the parse (commonmark.js takes its own time over 100,000 `_`),
  // each held against the same page without what makes it hostile, parsed the same way. The best
  // of up to three runs of each, taken in turns, as the readers' size tests above; the pass
  // changes the tree, so each run gets a fresh parse.
  const pass = (md: string) => {
    const doc = parseGfm(md);
    const t0 = performance.now();
    assignHeadingIds(doc);
    return performance.now() - t0;
  };
  const best = (hostile: string, benign: string): [number, number] => {
    const ms: [number, number] = [Infinity, Infinity];
    for (let i = 0; i < 3 && Math.max(...ms) >= 50; i++) for (const k of [0, 1] as const) ms[k] = Math.min(ms[k], pass(k === 0 ? hostile : benign));
    return ms;
  };
  const K64 = 64 * 1024;
  it.each([
    // Docusaurus's regex is quadratic on each of the first two (7 s and 4 s here), and linear on
    // its page without the run of whitespace: the first ends in `}`, so it reaches the scan; the
    // second never ends in `}`, and the regex tries every start anyway.
    ["a run of U+3000 before `{#}`", `## a${"\u3000".repeat(K64)}{#}\n`, `## a${"x".repeat(K64)}{#}\n`],
    ["a run of spaces before an unclosed `{#`", `## a${" ".repeat(K64)}{#b\n`, `## a${"x".repeat(K64)}{#b\n`],
    ["`{#` 500,000 times", `## ${"{#".repeat(500_000)}}\n`, `## ${"(#".repeat(500_000)}}\n`],
    ["a cut across 200,000 nodes", `## x {#${"a_".repeat(100_000)}}\n`, `## x (#${"a_".repeat(100_000)}}\n`],
    ["50,000 headings of one text", "## aaaaa\n".repeat(50_000), Array.from({ length: 50_000 }, (_, i) => `## ${String(i).padStart(5, "0")}\n`).join("")],
    ["a 1 MB heading of CJK", `## ${"設".repeat(1 << 20)}\n`, `## ${"word ".repeat((1 << 20) / 5)}\n`],
  ])("%s: under 250 ms, or within 10× of the page without it", { timeout: 120_000 }, (what, hostileMd, benignMd) => {
    const [hostile, benign] = best(hostileMd, benignMd);
    expect(hostile, `${what}: ${Math.round(hostile)} ms against ${Math.round(benign)} ms`).toBeLessThan(Math.max(250, 10 * benign));
  });

  it("gives the 1 MB heading no id: it's over the length limit", () => {
    expect(idsOf(`## ${"設".repeat(1 << 20)}`)).toEqual([null]);
  });
});

describe("hashTarget: what a link's fragment asks the page to scroll to", () => {
  it.each([
    ["#setup", "setup"],
    ["/p/x#gr%C3%B6%C3%9Fe", "größe"],
    ["#", ""],
    ["/p/x#", ""],
    ["#TOP", "TOP"],
    ["/p/x", null],
    ["#t=AAAA", null],
    ["#%C3", null],
    ["#a#b", null],
  ])("%j is %j", (href, want) => {
    expect(hashTarget(href)).toBe(want);
  });
});
