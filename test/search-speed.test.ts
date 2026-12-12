import { describe, expect, it } from "vitest";
import { parseQuery, type SearchDoc, SearchIndex } from "../src/core/search.js";
import { bestInTurns } from "./helpers.js";

// People's search (`match`) at the scale the bench holds agents' search to (5,000 pages), on a
// vocabulary of tens of thousands of words, where completions and corrections have the most
// to look through. Each is timed against plain BM25 on the same index, in turns (AGENTS.md:
// never an absolute bound; a loaded CI runner is 4-8x slower at both).

let seed = 11;
const rand = () => ((seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31);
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

const run = (what: string) => {
  if (what === "bm25") for (const q of queries.bm25) ix.search(q, 25, half);
  else for (const q of parsed[what as keyof typeof queries]) ix.match(q, half);
};

describe("people's search at 5,000 pages", () => {
  it("each option within 4x of plain BM25, measured in turns", () => {
    run("prefix"); // the first call builds the vocabulary: timed below, not here
    const [bm25, prefix, typo, phrase] = bestInTurns(run, ["bm25", "prefix", "typo", "phrase"]);
    console.log(`40 queries each: bm25 ${bm25.toFixed(1)} ms, prefix ${prefix.toFixed(1)} ms, typo ${typo.toFixed(1)} ms, phrase ${phrase.toFixed(1)} ms`);
    expect(prefix).toBeLessThan(4 * bm25);
    expect(typo).toBeLessThan(4 * bm25);
    expect(phrase).toBeLessThan(4 * bm25);
  }, 60_000);

  it("the first people's query, which builds the vocabulary, costs at most one index build more", () => {
    const build = (what: string) => {
      const fresh = new SearchIndex(DOCS, { positions: true });
      if (what === "first") fresh.match(parsed.prefix[0]!, half);
    };
    const [index, first] = bestInTurns(build, ["index", "first"]);
    console.log(`index build ${index.toFixed(0)} ms; with the first people's query ${first.toFixed(0)} ms`);
    expect(first).toBeLessThan(2 * index);
  }, 120_000);

  it("the first phrase, which reads the pages it needs, costs at most one index build more, at worst", () => {
    // The two commonest words: nearly every page holds both, so nearly every page is read.
    const worst = parseQuery(`"${VOCAB[0]} ${VOCAB[1]}"`);
    const build = (what: string) => {
      const fresh = new SearchIndex(DOCS, { positions: true });
      if (what === "first") fresh.match(worst, half);
    };
    const [index, first] = bestInTurns(build, ["index", "first"]);
    console.log(`index build ${index.toFixed(0)} ms; with the first phrase, at worst ${first.toFixed(0)} ms`);
    expect(first).toBeLessThan(2 * index);
  }, 120_000);

  it("finds what each kind of query asks for", () => {
    // Not a timing: a sanity check that the timed queries did the work they're named for.
    expect(parsed.prefix.every((q) => q.last)).toBe(true);
    expect(parsed.phrase.every((q) => q.phrases.length === 1)).toBe(true);
    expect(parsed.typo.filter((q) => ix.match(q, () => true).hits.length > 0).length).toBeGreaterThan(parsed.typo.length / 2);
  });
});
