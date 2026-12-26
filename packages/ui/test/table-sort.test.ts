import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { renderMarkdown } from "../src/markdown.js";
import { drawnText, isApart, placeOf, rangesOf } from "../src/page-words.js";
import { addSorting, comparer, inPageOrder, printInPageOrder, sortBy } from "../src/table-sort.js";

// A table sorted in the page view: its rows as a column orders them, and everything that reads the page
// (comments' words, print) finding the page's own order under it.

function draw(markdown: string): HTMLElement {
  const root = document.createElement("div");
  root.innerHTML = renderMarkdown(markdown, { pagePath: "knowledge/a.md", pageIds: new Map([["knowledge/b.md", "b"]]) });
  document.body.replaceChildren(root);
  addSorting(root);
  return root;
}
afterEach(() => document.body.replaceChildren());
const table = (head: string[], ...rows: string[][]) => [head, head.map(() => "---"), ...rows].map((r) => `| ${r.join(" | ")} |`).join("\n");
const column = (root: ParentNode, i = 0) => [...root.querySelectorAll("tbody tr")].map((r) => r.children[i]!.textContent);
const buttons = (root: ParentNode) => [...root.querySelectorAll<HTMLButtonElement>("th > .dw-sort")];
const sorts = (root: ParentNode) => [...root.querySelectorAll("th")].map((th) => th.getAttribute("aria-sort"));

describe("a header's button", () => {
  it("is marked by an arrow, never an emoji: a phone draws some arrows as one unless told not to", () => {
    const css = readFileSync(join(import.meta.dirname, "../src/theme.css"), "utf8");
    const markers = [...css.matchAll(/\.dw-sort::before \{ content: "([^"]+)"/g)].map(([, text]) => text!.replace(/\\([0-9A-F]+)/g, (_, hex: string) => String.fromCodePoint(parseInt(hex, 16))));
    expect(markers).toHaveLength(3);
    for (const marker of markers) expect(marker).toMatch(/^(\P{Emoji}|\p{Emoji}\uFE0E)$/u);
  });

  it("sorts up, then down, then puts the page's order back, saying which", () => {
    const root = draw(table(["Name", "Port"], ["web", "80"], ["api", "8080"], ["db", "443"]));
    const body = root.querySelector("tbody")!;
    const nodes = [...body.childNodes];
    const [name, port] = buttons(root);
    expect(buttons(root).map((b) => [b.type, b.getAttribute("aria-label"), b.textContent])).toEqual([["button", "Sort by Name", ""], ["button", "Sort by Port", ""]]);
    sortBy(port!);
    expect([column(root, 1), sorts(root)]).toEqual([["80", "443", "8080"], [null, "ascending"]]);
    sortBy(port!);
    expect([column(root, 1), sorts(root)]).toEqual([["8080", "443", "80"], [null, "descending"]]);
    sortBy(port!);
    expect(sorts(root)).toEqual([null, null]);
    // The very nodes, the space between the rows too.
    expect([...body.childNodes]).toEqual(nodes);
    sortBy(port!); // and round again
    expect(column(root, 1)).toEqual(["80", "443", "8080"]);
    sortBy(port!);
    sortBy(port!);
    // Another column starts from the page's order, and clears the first's.
    sortBy(port!);
    sortBy(name!);
    expect([column(root), sorts(root)]).toEqual([["api", "db", "web"], ["ascending", null]]);
    sortBy(name!);
    sortBy(name!);
    expect([...body.childNodes]).toEqual(nodes);
  });

  it("is there once, and only where there are rows to sort", () => {
    const root = draw(`${table(["One"], ["a"])}\n\n${table(["", "Two"], ["a", "b"], ["c", "d"])}\n\n| None |\n| --- |\n`);
    addSorting(root);
    expect(buttons(root).map((b) => b.getAttribute("aria-label"))).toEqual(["Sort by column 1", "Sort by Two"]);
  });

  it("keeps equal rows as the page has them, and blank ones last, both ways", () => {
    const root = draw(table(["K", "V"], ["b", "1"], ["", "2"], ["a", "3"], ["b", "4"], ["-", "5"], ["a", "6"], ["\u2014", "7"], ["N/A", "8"]));
    const [k] = buttons(root);
    sortBy(k!);
    expect(column(root, 1)).toEqual(["3", "6", "1", "4", "2", "5", "7", "8"]);
    sortBy(k!);
    expect(column(root, 1)).toEqual(["1", "4", "3", "6", "2", "5", "7", "8"]);
  });

  it("leaves the focus where it was, in a row it moves", () => {
    const root = draw(table(["K"], ["[z](b.md)"], ["a"]));
    const link = root.querySelector("a")!;
    link.focus();
    sortBy(buttons(root)[0]!);
    expect(column(root)).toEqual(["a", "z"]);
    expect(document.activeElement).toBe(link);
  });
});

describe("a column's order", () => {
  it.each<[string, string[], string[]]>([
    ["whole numbers", ["10", "9", "-1", "0"], ["-1", "0", "9", "10"]],
    ["thousands and decimals", ["1,000", "999.5", ".5", "1,000,000"], [".5", "999.5", "1,000", "1,000,000"]],
    ["a typed minus", ["\u22123", "2", "-4"], ["-4", "\u22123", "2"]],
    ["one unit throughout", ["12 ms", "9 ms", "100 ms"], ["9 ms", "12 ms", "100 ms"]],
    ["percentages", ["25%", "5%", "100%"], ["5%", "25%", "100%"]],
    ["one currency", ["$1,200", "$90", "-$5"], ["-$5", "$90", "$1,200"]],
    // Not numbers of one kind: text, its digits by value.
    ["two units", ["2 s", "10 ms", "1 h"], ["1 h", "2 s", "10 ms"]],
    ["two currencies", ["$2", "\u20ac1"], ["$2", "\u20ac1"]],
    ["one word among numbers", ["10", "9", "many"], ["9", "10", "many"]],
    ["versions", ["v1.10", "v1.9", "v1.2"], ["v1.2", "v1.9", "v1.10"]],
    ["dates", ["2026-11-02", "2025-12-31", "2026-02-01"], ["2025-12-31", "2026-02-01", "2026-11-02"]],
    ["letters whatever their case", ["b", "A", "a", "B"], ["A", "a", "b", "B"]],
    ["commas that part no thousands", ["1,5", "1,25"], ["1,5", "1,25"]],
  ])("%s", (_name, cells, want) => {
    const compare = comparer(cells);
    const got = [...cells].sort(compare);
    // Case and like differences may tie or not by the machine's language: compared by what must hold.
    if (/case/.test(_name)) expect(got.map((c) => c.toLowerCase())).toEqual(want.map((c) => c.toLowerCase()));
    else expect(got).toEqual(want);
  });

  it("is of numbers though some cells are blank", () => {
    const compare = comparer(["1,000", "", "999", "\u2013", "n/a"]);
    expect(compare("1,000", "999")).toBeGreaterThan(0);
  });
});

describe("print", () => {
  it("has the page's order, and the screen its own again after", () => {
    const root = draw(`${table(["K"], ["b"], ["c"], ["a"])}\n\n${table(["K"], ["y"], ["x"])}`);
    const stop = printInPageOrder(root);
    sortBy(buttons(root)[0]!);
    sortBy(buttons(root)[0]!);
    const [first, second] = [...root.querySelectorAll("table")];
    window.dispatchEvent(new Event("beforeprint"));
    expect([column(first!), column(second!)]).toEqual([["b", "c", "a"], ["y", "x"]]);
    window.dispatchEvent(new Event("afterprint"));
    expect([column(first!), column(second!)]).toEqual([["c", "b", "a"], ["y", "x"]]);
    stop();
    window.dispatchEvent(new Event("beforeprint"));
    expect(column(first!)).toEqual(["c", "b", "a"]);
  });
});

type Rng = () => number;
/** mulberry32: the same numbers for a seed on every machine. */
const rng = (seed: number): Rng => () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
};
const pick = <T>(r: Rng, xs: readonly T[]): T => xs[Math.floor(r() * xs.length)]!;
const CELLS = ["yes", "no", "5%", "15%", "10", "9", "", "-", "the canary", "**bold** it", "`x_y` z", "[a link](b.md)", "one *two* three", "[restricted page]", "\u6f22\u5b57"];
const page = (r: Rng) =>
  Array.from({ length: 1 + Math.floor(r() * 4) }, () => {
    if (r() < 0.35) return `Some ${pick(r, CELLS) || "words"} here`;
    const wide = 1 + Math.floor(r() * 3);
    const row = () => Array.from({ length: wide }, () => pick(r, CELLS));
    return table(row(), ...Array.from({ length: 1 + Math.floor(r() * 6) }, row));
  }).join("\n\n");
const bare = (s: string) => s.replace(/\s/g, "");

describe("the page's words, whatever's sorted", () => {
  it.each([1, 2, 3, 4])("are the same text; each place's ranges hold its words; a selection is what it holds, or apart (seed %i)", { timeout: 60_000 }, async (seed) => {
    const r = rng(seed);
    const seen = { moved: 0, several: 0, apart: 0, whole: 0 };
    for (let n = 0; n < 60; n++) {
      if (n % 20 === 19) await new Promise((done) => setImmediate(done)); // happy-dom's trees live till the task ends
      const markdown = page(r);
      const root = draw(markdown);
      const before = drawnText(root);
      const as = root.textContent;
      for (let k = Math.floor(r() * 5); k > 0 && buttons(root).length; k--) sortBy(pick(r, buttons(root)));
      const drawn = drawnText(root);
      expect(drawn.page.text, markdown).toBe(before.page.text);
      seen.moved += Number(root.textContent !== as);
      const { text } = drawn.page;
      for (let k = 0; k < 8; k++) {
        const start = Math.floor(r() * text.length);
        const place = { start, end: Math.min(text.length, start + 1 + Math.floor(r() * 60)) };
        const ranges = rangesOf(drawn, place);
        expect(bare(ranges.map(String).join("")), markdown).toBe(bare(text.slice(place.start, place.end)));
        seen.several += Number(ranges.length > 1);
        // Read before the sort, the same place holds the same words still.
        expect(rangesOf(before, place).map(String)).toEqual(ranges.map(String));
      }
      // What a drag selects, from anywhere to anywhere on the screen.
      const nodes: Text[] = [];
      const walk = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
      while (walk.nextNode()) if ((walk.currentNode as Text).data.trim()) nodes.push(walk.currentNode as Text);
      for (let k = 0; k < 8 && nodes.length; k++) {
        const [a, b] = [Math.floor(r() * nodes.length), Math.floor(r() * nodes.length)].sort((x, y) => x - y) as [number, number];
        const range = document.createRange();
        range.setStart(nodes[a]!, 0);
        range.setEnd(nodes[b]!, nodes[b]!.data.length);
        if (isApart(drawn, range)) {
          seen.apart++;
          expect(placeOf(drawn, range)).toBeNull();
          // It's so: the page has these words nowhere in a row.
          expect(bare(text).includes(bare(range.toString())) && !root.querySelector("[aria-sort]"), markdown).toBe(false);
          continue;
        }
        seen.whole++;
        const place = placeOf(drawn, range)!;
        // The page's order may differ from the screen's within it, but never what's in it.
        expect([...bare(text.slice(place.start, place.end))].sort().join(""), markdown).toBe([...bare(range.toString())].sort().join(""));
      }
    }
    expect([seen.moved > 15, seen.several > 25, seen.apart > 15, seen.whole > 100], JSON.stringify(seen)).toEqual([true, true, true, true]);
  });

  it("mark a comment's words in each row they run through", () => {
    const root = draw(table(["K"], ["b one"], ["c two"], ["a three"]));
    const { text } = drawnText(root).page;
    const place = { start: text.indexOf("one"), end: text.indexOf("two") + 3 };
    expect(rangesOf(drawnText(root), place).map((r) => bare(String(r)))).toEqual(["onectwo"]);
    sortBy(buttons(root)[0]!);
    expect(column(root)).toEqual(["a three", "b one", "c two"]);
    expect(rangesOf(drawnText(root), place).map((r) => bare(String(r)))).toEqual(["one", "ctwo"]);
    expect([...inPageOrder(root.querySelector("tbody")!)].map((n) => bare(n.textContent ?? "")).filter(Boolean)).toEqual(["bone", "ctwo", "athree"]);
  });

  it("mark a comment's words from the last row to the text under it, and nothing between on the screen", () => {
    const root = draw(`${table(["K"], ["b"], ["a last"])}\n\nunder it\n`);
    const { text } = drawnText(root).page;
    const place = { start: text.indexOf("last"), end: text.indexOf("under") + 5 };
    sortBy(buttons(root)[0]!);
    expect(rangesOf(drawnText(root), place).map((r) => bare(String(r)))).toEqual(["last", "under"]);
  });
});
