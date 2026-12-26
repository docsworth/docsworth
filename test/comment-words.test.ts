import { describe, expect, it } from "vitest";
import { AROUND, EFFORT, findWords, type Place, placesOf, searched, type Words, wordsAt } from "../src/core/comment-words.js";
import { rng } from "./acl-oracle.js";

// Finding the words a comment is on (R15): exact but for spacing, whole words, and no guess.

/** `words` as a selection of the nth `exact` in `text`. */
const select = (text: string, exact: string, nth = 0): Words => {
  let at = text.indexOf(exact);
  for (; nth > 0; nth--) at = text.indexOf(exact, at + 1);
  if (at < 0) throw new Error(`no ${exact}`);
  return wordsAt(text, at, at + exact.length);
};
/** What's found, in `now`, of a selection made in `then`: the words, and what follows them. */
const found = (then: string, exact: string, now: string, nth = 0) => {
  const p = findWords(searched(now), select(then, exact, nth));
  return p === null || p === "several" ? p : `${now.slice(p.start, p.end)}|${now.slice(p.end, p.end + 12)}`;
};

const STEP = "Watch the canary: Shipyard sends 5% of traffic for 10 minutes, then 25%, then 100%.";

describe("words found again (R15)", () => {
  it("whatever changed around them, and however they're spaced", () => {
    expect(found(STEP, "sends 5% of traffic", STEP)).toBe("sends 5% of traffic| for 10 minu");
    expect(found(STEP, "sends 5% of traffic", "Now it\n\nsends 5%\n of  traffic at once.")).toBe("sends 5%\n of  traffic| at once.");
    expect(found("a\u00a0b c", "a\u00a0b", "x a b c")).toBe("a b| c");
  });

  it.each([
    ["a letter's case", "Sends 5% of traffic"],
    ["one word", "sends 5% of the traffic"],
    ["punctuation", "sends 5% of, traffic"],
    ["words gone", "sends traffic"],
  ])("not where %s differs: nothing near enough is taken", (_what, now) => {
    expect(found(STEP, "sends 5% of traffic", now)).toBeNull();
  });

  it.each([
    ["5%", "sends 15% of"], ["5%", "sends 0.5% of"], ["5%", "sends 1,5% of"], ["10", "for 10.5 minutes"], ["10", "for 10,000 of"], ["10", "for 100 minutes"],
    ["canary", "canary2 is up"], ["canary", "the canary_hold flag"], ["for", "wait therefor it"],
  ])("`%s` isn't in `%s`: a whole word stays one", (exact, now) => {
    expect(found(STEP, exact, now)).toBeNull();
  });
  it.each([["10", "wait 10. Then"], ["5%", "a 5%-step"], ["canary", "\u201ccanary\u201d"], ["10", "wait .10"]])("`%s` is in `%s`", (exact, now) => {
    expect(found(STEP, exact, now)?.split("|")[0]).toBe(exact);
  });
  it("part of a word is found in one, as it was selected; and a script with no spaces has no words' edges", () => {
    expect(found("the canary", "can", "a canteen")).toBe("can|teen");
    expect(found("\u3002\u90e8\u7f72\u670d\u52a1", "\u90e8\u7f72", "\u518d\u90e8\u7f72\u4e00\u6b21")).toBe("\u90e8\u7f72|\u4e00\u6b21");
  });

  it("of several, the one with both sides as they were", () => {
    const then = "alpha yes beta yes gamma yes";
    expect([0, 1, 2].map((n) => found(then, "yes", then, n))).toEqual(["yes| beta yes ga", "yes| gamma yes", "yes|"]);
    const rows = ["the first database cluster is backed up:", "the second database cluster is replicated:", "the third storage cluster is encrypted:"];
    const table = (...of: number[]) => of.map((i) => `${rows[i]} yes`).join(" ");
    expect(found(table(0, 1, 2), "yes", `New first. ${table(0, 1, 2)}`, 1)).toBe("yes| the third s");
    // Its own row went: the row above has what stood after it, and isn't it.
    expect(found(table(0, 1, 2), "yes", table(0, 2), 1)).toBe("several");
  });
  it("and which one isn't guessed: where two are as good, or a side is short for another reason than the page's edge", () => {
    const twice = "Run it, then wait for the page to turn green before you go on. ";
    expect(found(twice.repeat(3), "turn green", twice.repeat(3), 1)).toBe("several");
    const start = "yes, and that is all there is to say of the first step. ";
    expect(found(start, "yes", `Not so. ${start}A yes.`)).toBe("several");
    expect(found("so, for all the steps there are, yes", "yes", "so, for all the steps there are, yes or no. A yes")).toBe("several");
  });

  it("cuts them from the text looked in, spaces as one", () => {
    const text = `${"x".repeat(50)}\n\n  sends   5%\n${"y".repeat(50)}`;
    const p = findWords(searched(text), { exact: "sends5%", before: "", after: "" }) as Place;
    expect(wordsAt(text, p.start, p.end)).toEqual({ exact: "sends 5%", before: `${"x".repeat(AROUND - 1)} `, after: ` ${"y".repeat(AROUND - 1)}` });
  });

  it("finds any words of any text in their own place, or says it can't tell", () => {
    const r = rng(7);
    const bits = ["yes", "no", " ", " ", "\n", ".", ",", "5", "0.5", "10", "%", "step", "a", "ab", "\u00e9", "\ud83d\ude80"];
    let sure = 0;
    for (let n = 0; n < 4000; n++) {
      const text = Array.from({ length: 3 + Math.floor(r() * 40) }, () => bits[Math.floor(r() * bits.length)]!).join("");
      const start = Math.floor(r() * text.length);
      const end = start + 1 + Math.floor(r() * (text.length - start));
      const chosen = text.slice(start, end);
      const p = findWords(searched(text), wordsAt(text, start, end));
      if (!chosen.trim()) {
        expect(p).toBeNull();
        continue;
      }
      if (p === "several") continue;
      sure++;
      const lead = chosen.length - chosen.trimStart().length;
      expect(p, JSON.stringify([text, chosen])).toEqual({ start: start + lead, end: start + chosen.trimEnd().length });
    }
    expect(sure).toBeGreaterThan(3000);
  });

  it("finds every place words are, overlapping ones too", () => {
    const r = rng(11);
    let many = 0;
    for (let n = 0; n < 4000; n++) {
      // Of two letters of a script with no words' edges, so each is a place.
      const text = Array.from({ length: 1 + Math.floor(r() * 24) }, () => (r() < 0.8 ? "\u6f22" : "\u5b57")).join("");
      const start = Math.floor(r() * text.length);
      const exact = r() < 0.9 ? text.slice(start, start + 1 + Math.floor(r() * 6)) : "\u5b57\u5b57\u6f22\u5b57\u5b57";
      const want: Place[] = [];
      for (let i = text.indexOf(exact); i !== -1; i = text.indexOf(exact, i + 1)) want.push({ start: i, end: i + exact.length });
      expect(placesOf(searched(text), exact), JSON.stringify([text, exact])).toEqual(want);
      if (want.length > 1) many++;
    }
    expect(many).toBeGreaterThan(1000);
  });

  it("counts every place for someone choosing one, past what an answer may cost", () => {
    const MANY = EFFORT / 40 + 1;
    expect(placesOf(searched("!".repeat(MANY)), "!")).toHaveLength(MANY);
  });

  it("stops where looking would take too long: as not there", () => {
    // Each letter of its own to a script with no words' edges: a place each.
    const page = searched("\u6f22".repeat(200_000));
    const effort = { left: EFFORT };
    const words = { exact: "\u6f22".repeat(300), before: "b", after: "b" };
    let asked = 0;
    while (findWords(page, words, effort) === "several") asked++;
    expect(asked).toBeGreaterThan(0);
    expect(asked).toBeLessThan(5);
    expect(findWords(searched("a b"), { exact: "b", before: "", after: "" }, { left: 0 })).toBeNull();
  });
});
