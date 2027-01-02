import { describe, expect, it } from "vitest";
import { type ParsedQuery, parseQuery, type SearchDoc, SearchIndex } from "../src/core/search.js";
import { bestInTurns } from "./helpers.js";

// People's search (`match`) at the scale the bench holds agents' search to (5,000 pages), on a
// vocabulary of tens of thousands of words, where completions and corrections have the most
// to look through. Each is timed against plain BM25 on the same index, in turns (AGENTS.md:
// never an absolute bound; a loaded CI runner is 4-8x slower at both).

// The product stays within what a double holds. One that didn't looped after 15,337 draws, which made
// 1,926 words: too few for a cost that grows with the vocabulary to show.
let seed = 11;
const rand = () => (seed = (seed * 48271) % 2147483647) / 2147483647;
const LETTERS = "abcdefghiklmnoprstuvy";
const VOCAB = [
  ...new Set(
    Array.from({ length: 48_000 }, () =>
      Array.from({ length: 4 + Math.floor(rand() * 7) }, () => LETTERS[Math.floor(rand() * LETTERS.length)]).join(""),
    ),
  ),
];
// Zipf-like: a few words are on most pages, most are on a few.
const word = () => VOCAB[Math.floor(VOCAB.length * rand() ** 3)]!;
const words = (n: number) => Array.from({ length: n }, word).join(" ");
const DOCS: SearchDoc[] = Array.from({ length: 5000 }, (_, i) => ({ title: words(5), headings: [words(3), words(3)], description: words(10), body: words(300), keywords: [`page-${i}`] }));
const ix = new SearchIndex(DOCS, { positions: true });
const half = (i: number) => i % 2 === 0;

// Real words of the corpus, to type part of, misspell and quote.
const common = Array.from({ length: 40 }, (_, i) => VOCAB[i * 7]!);
const queries = {
  bm25: common.map((w, i) => `${w} ${common[(i + 1) % common.length]} `),
  prefix: common.map((w, i) => `${common[(i + 1) % common.length]} ${w.slice(0, 2 + (i % 3))}`),
  typo: common.filter((w) => w.length >= 5).map((w) => `${w.slice(0, 2)}${w[3]}${w[2]}${w.slice(4)} `),
  phrase: DOCS.slice(0, 40).map((d) => `"${d.body.split(" ").slice(10, 12).join(" ")}"`),
};
const parsed = Object.fromEntries(Object.entries(queries).map(([k, qs]) => [k, qs.map(parseQuery)])) as Record<keyof typeof queries, ReturnType<typeof parseQuery>[]>;

// Asked five times over: a batch under 50 ms is timed once (`bestInTurns`), and once is mostly warming up.
const run = (what: string) => {
  for (let n = 0; n < 5; n++) {
    if (what === "bm25") for (const q of queries.bm25) ix.search(q, 25, half);
    else for (const q of parsed[what as keyof typeof queries]) ix.match(q, half);
  }
};

describe("people's search at 5,000 pages", () => {
  it("each option within 4x of plain BM25, measured in turns", () => {
    run("prefix"); // the first call builds the vocabulary: timed below, not here
    const [bm25, prefix, typo, phrase] = bestInTurns(run, ["bm25", "prefix", "typo", "phrase"]);
    console.log(`40 queries each, five times: bm25 ${bm25.toFixed(1)} ms, prefix ${prefix.toFixed(1)} ms, typo ${typo.toFixed(1)} ms, phrase ${phrase.toFixed(1)} ms`);
    expect(prefix).toBeLessThan(4 * bm25);
    expect(typo).toBeLessThan(4 * bm25);
    expect(phrase).toBeLessThan(4 * bm25);
  }, 60_000);

  // What a first query builds, held against the build of the index it's asked of. Each is timed by
  // itself: a build on both sides only added its own noise.
  const buildThenFirst = (q: ParsedQuery) => {
    let fresh: SearchIndex;
    return bestInTurns(
      (what) => {
        if (what === "build") fresh = new SearchIndex(DOCS, { positions: true });
        else fresh.match(q, half);
      },
      ["build", "first"],
    );
  };
  // The two commonest words: nearly every page holds both, so nearly every page the reader sees is read.
  const worst = parseQuery(`"${VOCAB[0]} ${VOCAB[1]}"`);

  it("the first people's query, which builds the vocabulary, costs at most one index build more", () => {
    const [build, first] = buildThenFirst(parsed.prefix[0]!);
    console.log(`index build ${build.toFixed(0)} ms; the first people's query ${first.toFixed(0)} ms, ${(first / build).toFixed(2)} of it`);
    expect(first).toBeLessThan(build);
  }, 120_000);

  it("the first phrase, which reads the pages it needs, costs at most one index build more, at worst", () => {
    const [build, first] = buildThenFirst(worst);
    console.log(`index build ${build.toFixed(0)} ms; the first phrase, at worst ${first.toFixed(0)} ms, ${(first / build).toFixed(2)} of it`);
    expect(first).toBeLessThan(build);
  }, 120_000);

  it("a phrase reads each page it needs once, and none its reader can't see", () => {
    // Counted, not timed: twice the pages is about twice the time, and a busy machine can be that slow.
    const pages = DOCS.slice(0, 500);
    const reads = pages.map(() => 0);
    const counted = new SearchIndex(pages.map((d, i) => ({ ...d, get body() { reads[i]!++; return d.body; } })), { positions: true });
    reads.fill(0); // the build read them all
    counted.match(worst, half);
    counted.match(worst, half);
    expect(reads.filter((n, i) => n > 0 && !half(i))).toEqual([]);
    expect(Math.max(...reads)).toBe(1);
    expect(reads.filter((n) => n === 1).length).toBeGreaterThan(200); // nearly all of the 250 it can see
  });

  it("finds what each kind of query asks for", () => {
    // Not a timing: a sanity check that the timed queries did the work they're named for.
    expect(parsed.prefix.every((q) => q.last)).toBe(true);
    expect(parsed.phrase.every((q) => q.phrases.length === 1)).toBe(true);
    expect(parsed.typo.filter((q) => ix.match(q, () => true).hits.length > 0).length).toBeGreaterThan(parsed.typo.length / 2);
  });
});
