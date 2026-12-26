import { describe, expect, it } from "vitest";
import { marksFor, marksIn, parseQuery, type SearchDoc, SearchIndex, sectionsOf, snippetAround } from "../src/core/search.js";

// The people-only engine (`SearchIndex.match`, behind `ui_search`): prefix on the last word,
// one typo, quoted phrases. Agents' `search()` never runs any of it
// (test/agent-search-unchanged.test.ts).

const index = (docs: Partial<SearchDoc>[]) => new SearchIndex(docs.map((d) => ({ title: "", body: "", ...d })), { positions: true });
const everyone = () => true;
const found = (ix: SearchIndex, q: string, accept: (i: number) => boolean = everyone) => ix.match(parseQuery(q), accept).hits.map((h) => h.index);
const scoreOf = (ix: SearchIndex, q: string, doc: number) => ix.match(parseQuery(q), everyone).hits.find((h) => h.index === doc)?.score;

describe("parseQuery", () => {
  it("completes the last word only while it's being typed, from two characters", () => {
    expect(parseQuery("deploy roll").last).toBe("roll");
    expect(parseQuery("deploy roll ").last).toBeNull();
    expect(parseQuery("roll-").last).toBeNull();
    expect(parseQuery("roll.").last).toBeNull();
    expect(parseQuery("r").last).toBeNull();
    // A stopword still completes: `in` on its way to `incident`.
    expect(parseQuery("in").last).toBe("in");
  });

  it("reads straight and curly quotes as phrases, an unclosed one as words", () => {
    expect(parseQuery('"deploy to production" now').phrases).toEqual([["deploy", "production"]]);
    expect(parseQuery("\u201cdeploy to production\u201d").phrases).toEqual([["deploy", "production"]]);
    const open = parseQuery('"deploy to production');
    expect(open.phrases).toEqual([]);
    expect(open.last).toBe("production");
    // Nothing completes inside quotes.
    expect(parseQuery('"rollback plan"').last).toBeNull();
    // A phrase of only stopwords is ignored; a phrase of one word is that word, exactly.
    expect(parseQuery('"the"').phrases).toEqual([]);
    expect(parseQuery('"rollback"').phrases).toEqual([]);
    expect(parseQuery('"rollback"').words.map((w) => w.term)).toEqual(["rollback"]);
  });

  it("reads at most 500 characters", () => {
    expect(parseQuery(`${"word ".repeat(200)}tail`).last).toBeNull();
  });
});

describe("prefix on the last word", () => {
  const ix = index([{ title: "Rollback a deploy", body: "rollback steps" }, { title: "Rollout plan", body: "rollout" }, { body: "cache" }, { body: "incident review" }]);

  it("finds the words it starts", () => {
    expect(found(ix, "roll").sort()).toEqual([0, 1]);
    expect(found(ix, "rol").sort()).toEqual([0, 1]);
    expect(found(ix, "rollb")).toEqual([0]);
  });

  it("not once the word is finished, nor from one character", () => {
    expect(found(ix, "roll ")).toEqual([]);
    expect(found(ix, "r")).toEqual([]);
  });

  it("completes a stopword", () => {
    expect(found(ix, "in")).toEqual([3]);
  });

  it("never drops to nothing while a word is typed through its inflection", () => {
    const words = ["deploying", "policies", "failed", "rollbacks"];
    const ix2 = index(words.map((w) => ({ body: `the ${w} page` })));
    for (const [i, word] of words.entries()) {
      let seen = false;
      for (let k = 2; k <= word.length; k++) {
        const hits = found(ix2, word.slice(0, k));
        if (hits.includes(i)) seen = true;
        else expect(seen, `${word.slice(0, k)} lost ${word} after finding it`).toBe(false);
      }
      expect(seen, word).toBe(true);
    }
  });

  it("scores a completion at 0.8 of the word itself", () => {
    const one = index([{ body: "rollback" }]);
    expect(scoreOf(one, "rollba", 0)! / scoreOf(one, "rollback ", 0)!).toBeCloseTo(0.8, 2);
    // An exact word outranks a completion of it.
    const two = index([{ body: "deployment" }, { body: "deploy" }]);
    expect(found(two, "deploy")).toEqual([1, 0]);
  });

  it("takes completions only from pages the caller may see, before choosing the shortest 50", () => {
    // 60 hidden pages each hold a completion shorter than the visible page's.
    const hidden = Array.from({ length: 60 }, (_, i) => ({ body: `roll${String.fromCharCode(97 + (i % 26))}${String.fromCharCode(97 + Math.floor(i / 26))}` }));
    const ix3 = index([...hidden, { body: "rollercoaster" }]);
    const visible = (i: number) => i === 60;
    const r = ix3.match(parseQuery("roll"), visible);
    expect(r.hits.map((h) => h.index)).toEqual([60]);
    // No hidden page's word is a matched term.
    expect([...r.terms].sort()).toEqual(["rollercoaster"]);
  });
});

describe("one typo", () => {
  const ix = index([{ body: "rollback" }, { body: "kubernetes cluster" }, { body: "refund" }, { body: "deploying" }]);

  it("forgives one insert, delete, substitution or swap in a word of five or more", () => {
    expect(found(ix, "rollbak ")).toEqual([0]);
    expect(found(ix, "kuberntes ")).toEqual([1]);
    expect(found(ix, "refnud ")).toEqual([2]);
    expect(found(ix, "rollbacck ")).toEqual([0]);
  });

  it("not under five characters, nor two typos", () => {
    expect(found(ix, "rfund ")).toEqual([2]);
    expect(found(index([{ body: "kube" }]), "kibe ")).toEqual([]);
    expect(found(ix, "rolbakk ")).toEqual([]);
  });

  it("not when the word matches a page the caller may see as typed", () => {
    expect(found(index([{ body: "deploy" }, { body: "deplay" }]), "deplay ")).toEqual([1]);
  });

  it("but when it matches only a hidden page as typed, it's corrected, as for a word nobody wrote", () => {
    expect(found(index([{ body: "deplay" }, { body: "deploy" }]), "deplay ", (i) => i === 1)).toEqual([1]);
  });

  it("takes corrections only from pages the caller may see, before choosing ten", () => {
    // Twelve hidden corrections sort before the visible one.
    const hidden = Array.from({ length: 12 }, (_, i) => ({ body: `${String.fromCharCode(97 + i)}ebra` }));
    const ix2 = index([...hidden, { body: "zebrx" }]);
    expect(found(ix2, "zebra ", (i) => i === 12)).toEqual([12]);
  });

  it("scores a correction at 0.6 of the word itself", () => {
    const one = index([{ body: "rollback" }]);
    expect(scoreOf(one, "rollbak ", 0)! / scoreOf(one, "rollback ", 0)!).toBeCloseTo(0.6, 2);
  });
});

describe("quoted phrases", () => {
  const ix = index([{ body: "deploy to production now" }, { body: "production deploy" }, { body: "deploy then go to production" }]);

  it("need their words side by side, stopwords dropped as the index drops them", () => {
    expect(found(ix, '"deploy to production"')).toEqual([0]);
    expect(found(ix, "\u201cdeploy to production\u201d")).toEqual([0]);
  });

  it("read an unclosed quote as words, and ignore a phrase of only stopwords", () => {
    expect(found(ix, '"deploy to production').sort()).toEqual([0, 1, 2]);
    expect(found(ix, '"the"')).toEqual([]);
  });

  it("read the body and headings as a reader sees them: a link's address doesn't split its words", () => {
    const ix2 = index([{ body: "The [refund failures runbook](../runbooks/refund.md) relies on retries." }, { headings: ["See [the guide](guide.md) first"] }]);
    expect(found(ix2, '"refund failures runbook relies"')).toEqual([0]);
    expect(found(ix2, '"guide first"')).toEqual([1]);
    // And the address itself is no phrase a reader sees.
    expect(found(ix2, '"runbooks refund"')).toEqual([]);
  });

  it("stay inside one field: one heading, one id or tag, the title, the body", () => {
    const fields = index([
      { headings: ["Rollback", "Plan"] },
      { headings: ["Rollback plan"] },
      { keywords: ["svc-rollback", "plan-a"] },
      { title: "Rollback", body: "plan" },
      { body: "rollback plan" },
    ]);
    expect(found(fields, '"rollback plan"').sort()).toEqual([1, 4]);
  });
});

describe("with nothing to complete, correct or quote", () => {
  it("ranks exactly as the agents' search", () => {
    let seed = 3;
    const rand = () => ((seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31);
    const vocab = "deploy rollback canary kubernetes postgres ledger refund webhook incident escalation certificate rotation backup restore latency".split(" ");
    const words = (n: number) => Array.from({ length: n }, () => vocab[Math.floor(rand() * vocab.length)]).join(" ");
    const docs = Array.from({ length: 300 }, () => ({ title: words(4), headings: [words(3)], body: words(80), keywords: [words(1)] }));
    const ix = new SearchIndex(docs, { positions: true });
    const plain = new SearchIndex(docs);
    const half = (i: number) => i % 2 === 0;
    for (const q of ["deploy rollback ", "kubernetes ", "incident escalation latency ", "postgres backup restore "]) {
      expect(ix.match(parseQuery(q), half).hits).toEqual(plain.search(q, 1000, half));
    }
  });
});

describe("marksIn", () => {
  it("marks whole words by their offsets in the text as written", () => {
    expect(marksIn("Rollback the deploy", { terms: new Set(["rollback", "deploy"]), phrases: [] })).toEqual([
      [0, 8],
      [13, 19],
    ]);
    // `deploying` is the stem `deploy`.
    expect(marksIn("Deploying now", { terms: new Set(["deploy"]), phrases: [] })).toEqual([[0, 9]]);
  });

  it("counts UTF-16 units, through letters lowercasing changes and astral ones", () => {
    const ist = parseQuery("\u0130stanbul ");
    const ix = index([{ body: "\u0130stanbul office" }]);
    const r = ix.match(ist, everyone);
    expect(marksIn("\u0130stanbul office", r)).toEqual([[0, 8]]);
    expect(marksIn("\u{1F680} launch", { terms: new Set(["launch"]), phrases: [] })).toEqual([[3, 9]]);
    const bold = "\u{1D400}\u{1D401}";
    expect(marksIn(`${bold} x`, { terms: new Set([bold.toLowerCase()]), phrases: [] })).toEqual([[0, 4]]);
  });

  it("marks a phrase's words only where they stand together, unless they're also asked for alone", () => {
    const text = "Resume paused merchants with webhooks resume --all";
    const ix = index([{ body: text }]);
    const phrase = ix.match(parseQuery('"resume paused merchants"'), everyone);
    expect(marksIn(text, phrase).map(([a, b]) => text.slice(a, b))).toEqual(["Resume", "paused", "merchants"]);
    const both = ix.match(parseQuery('"resume paused merchants" resume '), everyone);
    expect(marksIn(text, both).map(([a, b]) => text.slice(a, b))).toEqual(["Resume", "paused", "merchants", "resume"]);
  });

  it("marks a word's completions only where the word as typed isn't shown", () => {
    const texts = ["Roll back the backend, then the backlog", "Roll the backend", "back on call"];
    const ix = index(texts.map((body) => ({ body })));
    const marked = (q: string, ...shown: string[]) => {
      const found = marksFor(ix.match(parseQuery(q), everyone), shown);
      return shown.map((text) => marksIn(text, found).map(([a, b]) => text.slice(a, b)));
    };
    expect(marked("roll back", texts[0]!)).toEqual([["Roll", "back"]]);
    // It's shown nowhere here, so what it completes to is why the page was found.
    expect(marked("roll back", texts[1]!)).toEqual([["Roll", "backend"]]);
    // In the title is shown too.
    expect(marked("roll back", "Back office", texts[1]!)).toEqual([["Back"], ["Roll"]]);
    // Not a word any page holds: it's still being typed.
    expect(marked("roll backen", texts[0]!)).toEqual([["Roll", "backend"]]);
    // Asked for as well as completed to.
    expect(marked("backend back", texts[0]!)).toEqual([["back", "backend"]]);
  });

  it("marks a phrase only where its words stand together", () => {
    expect(marksIn("deploy to production, then production deploy", { terms: new Set(), phrases: [["deploy", "production"]] })).toEqual([
      [0, 6],
      [10, 20],
    ]);
  });
});

describe("sectionsOf", () => {
  it("splits a page at its headings, each heading's text as the page view reads it", () => {
    const s = sectionsOf("Intro text\n\n## Steps\n\nDo the rollback.\n\nUse `kubectl`\nnow\n---\n\nThen ![chart](c.png).\n");
    expect(s.headings).toEqual(["Steps", "Use kubectl\nnow"]);
    expect(s.sections).toEqual([
      { heading: -1, level: 0, text: "Intro text" },
      { heading: 0, level: 2, text: "Steps Do the rollback." },
      { heading: 1, level: 2, text: "Use kubectl now Then image: chart." },
    ]);
  });
});

describe("snippetAround", () => {
  it("cuts around the terms it's given, completions and corrections included", () => {
    const text = `${"filler ".repeat(80)}the rollback runbook ${"filler ".repeat(80)}`;
    expect(snippetAround(text, new Set(["rollback"]))).toMatch(/^\u2026.*rollback runbook/);
  });
});
