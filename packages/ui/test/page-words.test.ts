import { afterEach, describe, expect, it } from "vitest";
import { findWords, searched, wordsAt } from "../../../src/core/comment-words.js";
import { plainText } from "../../../src/core/search.js";
import { renderMarkdown } from "../src/markdown.js";
import { type DrawnText, drawnText, placeOf, rangeOf, UNSAID } from "../src/page-words.js";

// What's chosen in the page as drawn is looked for by the server in the page's markdown, and what the
// server cuts from there is looked for in the page as drawn. Two readings of one page: where they differ,
// a comment could land on other words than those chosen, or its words be on nobody's page.

const KNOWN = { pagePath: "knowledge/a.md", pageIds: new Map([["knowledge/b.md", "b"]]) };
function draw(markdown: string): HTMLElement {
  const root = document.createElement("div");
  root.innerHTML = renderMarkdown(markdown, { ...KNOWN, hashLinks: true, attachments: { knowledgeRoot: "knowledge", found: [] } });
  document.body.replaceChildren(root);
  return root;
}
afterEach(() => document.body.replaceChildren());
const said = (d: DrawnText, p: { start: number; end: number }) => d.page.text.slice(p.start, p.end).replace(/\s+/g, " ");
/** The range from the first `from` in the page to the end of the first `to`. */
function across(root: HTMLElement, from: string, to: string): Range {
  const at = (s: string) => {
    const walk = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    for (let n = walk.nextNode() as Text | null; n; n = walk.nextNode() as Text | null) if (n.data.includes(s)) return [n, n.data.indexOf(s)] as const;
    throw new Error(`no ${s}`);
  };
  const range = document.createRange();
  range.setStart(...at(from));
  const [node, i] = at(to);
  range.setEnd(node, i + to.length);
  return range;
}

type Rng = () => number;
/** mulberry32: the same numbers for a seed on every machine. */
const rng = (seed: number): Rng => () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
};
const pick = <T>(r: Rng, xs: readonly T[]): T => xs[Math.floor(r() * xs.length)]!;
const WORDS = ["yes", "no", "canary", "5%", "15%", "0.5", "Watch", "the", "deploy", "note", "tip", "a", "b", "漢字", "é", "x_y", "it's", "(see)"];
const some = (r: Rng, n: number) => Array.from({ length: 1 + Math.floor(r() * n) }, () => pick(r, WORDS)).join(pick(r, [" ", " ", "  ", "\n", ", ", ". "]));
const INLINES: ((r: Rng) => string)[] = [
  (r) => some(r, 5),
  (r) => `**${pick(r, WORDS)}**${pick(r, WORDS)}`,
  (r) => `*${some(r, 2)}*`,
  (r) => `~~${pick(r, WORDS)}~~`,
  (r) => `\`${some(r, 3).replace(/\n/g, " ")}\``,
  (r) => `[${some(r, 2)}](${pick(r, ["b.md", "none.md", "https://a.example/x"])})`,
  () => "[restricted page]",
  (r) => `![${pick(r, ["", ...WORDS])}](${pick(r, ["i.png", "https://a.example/i.png"])})`,
  () => "https://a.example/yes?a=b. &amp; &#x41; \\*",
  (r) => `${pick(r, WORDS)}<b>${pick(r, WORDS)}</b>${pick(r, ["<br>", "  \n", "\\\n"])}${pick(r, WORDS)}`,
];
const line = (r: Rng) => Array.from({ length: 1 + Math.floor(r() * 4) }, () => pick(r, INLINES)(r)).join(pick(r, [" ", "", " "]));
const flat = (s: string) => s.replace(/\s+/g, " ");
const BLOCKS: ((r: Rng) => string)[] = [
  line,
  line,
  (r) => `## ${flat(line(r))}`,
  (r) => `- ${flat(line(r))}\n- [ ] ${flat(line(r))}\n  1. ${flat(line(r))}`,
  (r) => `> ${flat(line(r))}`,
  (r) => `> [!NOTE]\n> ${flat(line(r))}`,
  (r) => `:::${pick(r, ["note", "tip[Mind]", "warning Mind"])}\n\n${line(r)}\n\n:::`,
  (r) => `| ${some(r, 1)} | b |\n| --- | --- |\n${Array.from({ length: 1 + Math.floor(r() * 4) }, () => `| ${pick(r, WORDS)} | ${flat(pick(r, INLINES)(r)).replace(/\|/g, "")} |`).join("\n")}`,
  (r) => `\`\`\`${pick(r, ["", "js", "mermaid"])}\n${some(r, 6)}\n\`\`\``,
  (r) => `<details>\n${pick(r, ["", "<summary>yes no</summary>\n"])}\n${line(r)}\n\n</details>`,
  () => "<div>raw</div>",
  () => "---",
];

describe("any words of the page as drawn", () => {
  it.each([1, 2, 3, 4])("are the ones the server finds, and come back to where they were (seed %i)", { timeout: 60_000 }, async (seed) => {
    const r = rng(seed);
    const seen = { back: 0, several: 0, unfound: 0, lost: 0 };
    for (let n = 0; n < 250; n++) {
      if (n % 50 === 49) await new Promise((done) => setImmediate(done)); // happy-dom's trees live till the task ends
      const markdown = Array.from({ length: 1 + Math.floor(r() * 6) }, () => pick(r, BLOCKS)(r)).join("\n\n");
      const drawn = drawnText(draw(markdown));
      const server = searched(plainText(markdown, " "));
      const { text } = drawn.page;
      for (let k = 0; k < 12; k++) {
        const at = Math.floor(r() * text.length);
        const chosen = { start: at, end: Math.min(text.length, at + 1 + Math.floor(r() * pick(r, [4, 30, 200]))) };
        if (!said(drawn, chosen).trim()) continue;
        // As a selection would give it.
        const range = rangeOf(drawn, chosen);
        const place = range && placeOf(drawn, range);
        if (!place) continue; // only what the app drew between two parts
        const sent = wordsAt(text, place.start, place.end);
        const there = findWords(server, sent);
        // Where the two differ: a Docusaurus box's marks, and an image with no words, which reads as its address.
        const alike = !/!\[\]|:::/.test(markdown);
        if (there === null || there === "several") {
          there ? seen.several++ : seen.unfound++;
          if (!there && alike) expect.fail(`${JSON.stringify(sent)} isn't in\n${markdown}\nas the server reads it: ${server.text}`);
          continue;
        }
        const kept = wordsAt(server.text, there.start, there.end);
        expect(kept.exact.replace(/\s/g, ""), markdown).toBe(sent.exact.replace(/\s/g, ""));
        // The nth of them there is the nth here, whatever's around it.
        const nth = (page: typeof server, start: number) => page.bare.slice(0, page.at.findIndex((i) => i >= start)).split(sent.exact.replace(/\s/g, "")).length;
        if (alike) expect(nth(server, there.start), `${JSON.stringify(sent)} in\n${markdown}`).toBe(nth(drawn.page, place.start));
        const back = findWords(drawn.page, kept);
        if (back === null || back === "several") {
          back ? seen.lost++ : 0;
          if (alike || !back) expect.fail(`${JSON.stringify(kept)} doesn't come back in\n${markdown}`);
          continue;
        }
        seen.back++;
        expect(back, `${JSON.stringify(sent)} in\n${markdown}`).toEqual(place);
        const again = rangeOf(drawn, back)!;
        expect(placeOf(drawn, again)).toEqual(place);
      }
    }
    expect(seen.back).toBeGreaterThan(1000);
    expect(seen.several).toBeGreaterThan(50);
  });
});

describe("a selection", () => {
  it("across blocks, less the spaces at its ends and what the app added", () => {
    const root = draw("## Roll\n\nWatch the *canary*. \n\n| u | v |\n| --- | --- |\n| x | z |\n");
    root.querySelector("h2")!.insertAdjacentHTML("beforeend", '<a class="dw-section-edit" href="#"></a>');
    const drawn = drawnText(root);
    expect(said(drawn, placeOf(drawn, across(root, "Roll", "x"))!)).toBe("Roll Watch the canary. u v x");
    const blank = document.createRange();
    blank.selectNodeContents(root.querySelector(".dw-section-edit")!);
    expect(placeOf(drawn, blank)).toBeNull();
    const all = document.createRange();
    all.selectNodeContents(document.body); // as Select all does
    expect(said(drawn, placeOf(drawn, all)!)).toBe("Roll Watch the canary. u v x z");
    // As a triple click does: to the start of the next block.
    const triple = document.createRange();
    triple.setStart(root.querySelector("p")!.firstChild!, 0);
    triple.setEnd(root.querySelector("th")!, 0);
    expect(said(drawn, placeOf(drawn, triple)!)).toBe("Watch the canary.");
  });

  it("of an image is its label, and of a diagram its source alone", () => {
    const root = draw("See ![a graph](i.png) here.\n\n```mermaid\ngraph TD\n```\n");
    const pre = root.querySelector("pre")!;
    const figure = document.createElement("figure");
    figure.className = "dw-diagram";
    pre.replaceWith(figure);
    figure.innerHTML = '<img alt="Diagram. Its source follows."><details class="dw-fold"><summary>Diagram source</summary></details>';
    figure.lastElementChild!.append(pre);
    const drawn = drawnText(root);
    expect(drawn.page.text.replace(/\s+/g, " ").trim()).toBe("See image: a graph here. graph TD");
    const range = rangeOf(drawn, placeOf(drawn, across(root, "See", "here"))!)!;
    expect(range.toString()).toBe("See  here");
    const image = findWords(drawn.page, { exact: "a graph", before: "", after: "" });
    expect(rangeOf(drawn, image as never)!.cloneContents().querySelector("img")).toBeTruthy();
  });

  it("of an image with no label isn't taken for another's: the server reads its address, which isn't drawn", () => {
    const root = draw("![](one.png) Watch it.\n\nThen ![Watch](two.png) it.\n");
    const [first] = root.querySelectorAll("img");
    const range = document.createRange();
    range.setStartBefore(first!);
    range.setEnd(first!.nextSibling!, " Watch".length);
    const drawn = drawnText(root);
    const place = placeOf(drawn, range)!;
    const words = wordsAt(drawn.page.text, place.start, place.end);
    expect(findWords(searched(plainText("![](one.png) Watch it.\n\nThen ![Watch](two.png) it.\n", "|")), words)).toBeNull();
    expect(words.exact).toContain(UNSAID);
  });

  it("is nowhere once the page has been drawn again", () => {
    const root = draw("Watch it.\n");
    const drawn = drawnText(root);
    const place = findWords(drawn.page, { exact: "Watch", before: "", after: "" }) as { start: number; end: number };
    expect(rangeOf(drawn, place)!.toString()).toBe("Watch");
    root.innerHTML = "<p>Other.</p>";
    expect(rangeOf(drawn, place)).toBeNull();
  });
});
