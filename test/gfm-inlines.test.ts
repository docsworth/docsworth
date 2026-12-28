import { HtmlRenderer } from "commonmark";
import { describe, expect, it } from "vitest";
import { Parser } from "../src/core/commonmark.js";
import { parseGfm } from "../src/core/gfm.js";
import { bestInTurns } from "./helpers.js";

// What GitHub reads as strikethrough and as a bare URL is held in packages/ui's page-content tests,
// through the page view. Here: that nothing else is read differently, and what the reading costs.

/** Numbers in [0, 1), the same for a seed (mulberry32). */
function randoms(seed: number): () => number {
  return () => {
    let t = (seed += 0x6d2b79f5);
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe("inlines", () => {
  it("are commonmark.js's own where there's no `~` and no URL", () => {
    // `processEmphasis` is ours, for `~`: its reading of `*` and `_` must stay commonmark.js's.
    const tokens = ["*", "**", "***", "_", "__", "___", "a", "b", "é", " ", " ", ".", "(", ")", "[", "]", "](u)", "![", "`", "\\", "&amp;", "<b>", "<urn:a>", "!", "1", '"', "'", "\n"];
    const next = randoms(1);
    const html = (doc: ReturnType<typeof parseGfm>) => new HtmlRenderer().render(doc);
    let emphasised = 0;
    for (let i = 0; i < 20_000; i++) {
      let text = "";
      for (let n = 2 + Math.floor(next() * 14); n > 0; n--) text += tokens[Math.floor(next() * tokens.length)];
      const expected = html(new Parser().parse(text));
      expect(html(parseGfm(text)), JSON.stringify(text)).toBe(expected);
      if (/<(em|strong)>/.test(expected)) emphasised++;
    }
    expect(emphasised).toBeGreaterThan(2000);
  });
});

// Each unit filled a page in a time that grew with its square while this was written, or would have
// if a search, a trim or a refused URL were begun again from each mark. Held against the same page
// with its `~`s and URL starts made plain letters, which does the rest of the work.
describe("a page of nothing but marks costs what it would without them", () => {
  const SIZE = 256 * 1024;
  const cases: [string, string, string?][] = [
    ["runs of ~ among * and _", "*~~_a"],
    ["www. in one long name", "_www.a"],
    ["https:// in one address, which the placeholder makes text", "https://", "[restricted page]"],
    ["hosts with an underscore", "https://a_b "],
    ["addresses that end in )", "(www.a.example/)))"],
    ["addresses that end in ;", "https://a.example/;&a;;"],
    ["text with none, in short runs", "a&"],
  ];
  it.each(cases)("%s", { timeout: 60_000 }, (_what, unit, end = "") => {
    const hostile = unit.repeat(Math.ceil(SIZE / unit.length)) + end;
    const benign = hostile.replaceAll("~", "x").replaceAll("www.", "wwx.").replaceAll("https:", "xttpx:");
    const [marks, plain] = bestInTurns(parseGfm, [hostile, benign]);
    expect(marks, `${Math.round(marks)} ms against ${Math.round(plain)} ms`).toBeLessThan(Math.max(250, 8 * plain));
  });
});

// A page of `~` alone has no rest of the work: made letters, it parses in a millisecond, so the
// bound above was 250 ms flat, and a busy runner took these to 261 ms (the 0.9.0 release). Held
// instead against the same marks in paragraphs of a kilobyte: the same delimiters, pairs and nodes,
// but no search can reach past its paragraph, so none grows with the page. About 1× when linear,
// and up to 2.3× by the wall clock with every core busy; with the opener search's floors deleted,
// the strikes took 64×, and with each `~` searching its paragraph again, both took 11×.
describe("a page of nothing but `~` costs what the same marks do in short paragraphs", () => {
  const SIZE = 256 * 1024;
  it.each([
    ["strikes that open and never close", "~~a ~b"],
    ["one closer after another", "~a~~b~"],
  ])("%s", { timeout: 60_000 }, (_what, unit) => {
    const page = unit.repeat(Math.ceil(SIZE / unit.length));
    const per = Math.ceil(1024 / unit.length);
    const paragraphs = `${unit.repeat(per)}\n\n`.repeat(Math.ceil(SIZE / (per * unit.length)));
    const [one, short] = bestInTurns(parseGfm, [page, paragraphs]);
    expect(one, `${Math.round(one)} ms against ${Math.round(short)} ms in short paragraphs`).toBeLessThan(5 * short);
  });
});

// GitHub's blocks (src/core/gfm-blocks.ts), against the same page with their markers made letters.
describe("a page of nothing but tasks, alerts and sections costs what it would without them", () => {
  const SIZE = 256 * 1024;
  const many = (unit: string) => unit.repeat(Math.ceil(SIZE / unit.length));
  const cases: [string, string][] = [
    ["tasks", many("- [ ] a\n")],
    ["a task's list in the last", many("- [x]\n\n  - [ ] a\n")],
    ["alerts", many("> [!NOTE]\n> a\n\n")],
    ["one alert's line, long", `> [!NOTE]${many(" ")}a\n> b`],
    ["sections", many("<details>\n<summary>a &amp; b</summary>\n\nc\n\n</details>\n\n")],
    ["sections never closed", many("<details>\n\n")],
    ["sections in one block", many("<details><summary>a</summary>b</details>")],
    ["a section in each item of a list", many("- <details>\n\n  a\n\n")],
    ["one block's marks and references", `<details>\n${many("<b>&#65;</b> &no; ")}\n</details>`],
    ["a tag that never ends", `<details>\n</details${many(" ")}`],
    ["comments that hold the tag", many("<!-- <details> -->\n\n")],
    ["one long comment", `<!-- <details> ${many("--!")} -->`],
  ];
  it.each(cases)("%s", { timeout: 60_000 }, (_what, hostile) => {
    const benign = hostile.replaceAll("[ ]", "(_)").replaceAll("[x]", "(x)").replaceAll("[!", "(!").replaceAll("details", "article").replaceAll("summary", "section");
    const [ours, plain] = bestInTurns(parseGfm, [hostile, benign]);
    expect(ours, `${Math.round(ours)} ms against ${Math.round(plain)} ms`).toBeLessThan(Math.max(250, 8 * plain));
  });
});
