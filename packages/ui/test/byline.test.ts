import { describe, expect, it } from "vitest";
import { wordsIn } from "../src/components/byline.js";

// How long a page is, from its text: a run of letters and digits is a word, and a Han or kana
// character is one by itself, as those are written without spaces.
describe("wordsIn", () => {
  it.each([
    ["", 0],
    ["  \n -- ... ", 0],
    ["Run it twice, then stop.", 5],
    ["Don't re-run 3 jobs", 4],
    ["Don\u2019t", 1],
    ["na\u00EFve cafe\u0301", 2],
    ["\u6F22\u5B57\u3068\u304B\u306A", 5],
    ["v2\u6F22\u5B57ok", 4],
    ["\uD55C\uAD6D\uC5B4 \uBB38\uC11C", 2],
  ])("%j has %i", (text, n) => expect(wordsIn(text)).toBe(n));

  it("counts a megabyte of one run", () => {
    expect(wordsIn("a-".repeat(500_000))).toBe(1);
    expect(wordsIn("a".repeat(1_000_000))).toBe(1);
  });
});
