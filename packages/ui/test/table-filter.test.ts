import { afterEach, describe, expect, it } from "vitest";
import { goTo } from "../src/components/comment-words.js";
import { renderMarkdown } from "../src/markdown.js";
import { drawnText, isApart, placeOf, rangesOf, skipsRows } from "../src/page-words.js";
import { addFilters, filterRows, isLeftOut, LONG_TABLE, showRow } from "../src/table-filter.js";
import { addSorting, inPageOrder, sortBy } from "../src/table-sort.js";

// A long table filtered in the page view: which rows stay on screen, and that whatever reads the page
// still finds every row. How the header stays in view is a real browser's to show: layout.e2e.test.ts.

function draw(markdown: string): HTMLElement {
  const root = document.createElement("div");
  root.innerHTML = renderMarkdown(markdown, { pagePath: "knowledge/a.md", pageIds: new Map([["knowledge/b.md", "b"]]) });
  document.body.replaceChildren(root);
  addSorting(root);
  addFilters(root);
  // As Prose hears it.
  root.addEventListener("input", (e) => filterRows(e.target as HTMLInputElement));
  return root;
}
afterEach(() => document.body.replaceChildren());
const table = (rows: readonly (readonly string[])[], head = rows[0]!.map((_, i) => `H${i}`)) => [head, head.map(() => "---"), ...rows].map((r) => `| ${r.join(" | ")} |`).join("\n");
const HOSTS = [["web", "80"], ["api", "8080"], ["db **main**", "5432"], ["cache", "[6379](b.md)"], ["one<br>two", "1"], ["Ledger", "9000"], ["queue", "5672"], ["search", "9200"], ["mail", "25"], ["dns", "53"], ["ntp", "123"], ["ssh `keys`", "22"]];
const field = (root: ParentNode) => root.querySelector<HTMLInputElement>(".dw-table-filter > input")!;
const type = (root: ParentNode, text: string) => {
  field(root).value = text;
  return filterRows(field(root));
};
const left = (root: ParentNode) => [...root.querySelectorAll("tbody tr")].filter((r) => !isLeftOut(r)).map((r) => r.children[0]!.textContent);

describe("the field over a long table", () => {
  it("is there over more than ten rows, once, and holds no text", () => {
    const short = table(HOSTS.slice(0, LONG_TABLE));
    const root = draw(`${short}\n\n${table(HOSTS.slice(0, LONG_TABLE + 1))}\n`);
    addFilters(root);
    expect(root.querySelectorAll(".dw-table-filter")).toHaveLength(1);
    const tools = root.querySelector(".dw-table-filter")!;
    expect([...root.querySelectorAll(".dw-table-scroll")].map((t) => t.previousElementSibling === tools)).toEqual([false, true]);
    expect(tools.textContent).toBe("");
    expect(field(root).getAttribute("aria-label")).toBe("Filter the rows of this table");
  });

  it("leaves the rows with a cell that shows what's typed, in any case, and says how many are left out", () => {
    const root = draw(table(HOSTS));
    expect(type(root, "  DB  main ")).toBe("1 of 12 rows, 11 left out");
    expect(left(root)).toEqual(["db main"]);
    expect(root.querySelector(".dw-table-filter")!.getAttribute("data-said")).toBe("1 of 12 rows, 11 left out");
    // By any cell, a link's words and code too; not across two.
    expect([type(root, "6379"), left(root)]).toEqual(["1 of 12 rows, 11 left out", ["cache"]]);
    expect([type(root, "keys"), left(root)]).toEqual(["1 of 12 rows, 11 left out", ["ssh keys"]]);
    expect(type(root, "web 80")).toBe("No row has that: all 12 are left out");
    // A line break in a cell is a space, as it looks.
    expect([type(root, "one two"), left(root)]).toEqual(["1 of 12 rows, 11 left out", ["onetwo"]]);
    // Not by the page's Markdown, which isn't shown.
    expect(type(root, "b.md")).toBe("No row has that: all 12 are left out");
    expect([type(root, " "), left(root).length]).toEqual(["", 12]);
    expect(root.querySelector(".dw-table-filter")!.hasAttribute("data-said")).toBe(false);
  });

  it("filters its own table alone, and stays as it is while the table is sorted", () => {
    const root = draw(`${table(HOSTS)}\n\n${table(HOSTS)}\n`);
    type(root, "80");
    const [one, two] = root.querySelectorAll("table");
    expect(left(one!)).toEqual(["web", "api"]);
    expect(left(two!)).toHaveLength(12);
    sortBy(one!.querySelector(".dw-sort")!);
    expect(left(one!)).toEqual(["api", "web"]);
    type(root, "");
    expect(left(one!).slice(0, 3)).toEqual(["api", "cache", "db main"]);
  });
});

describe("what reads the page under a filter", () => {
  it("finds every row, in the page's order", () => {
    const root = draw(table(HOSTS));
    const before = drawnText(root).page.text;
    const nodes = [...inPageOrder(root.querySelector("tbody")!)];
    type(root, "80");
    expect(drawnText(root).page.text).toBe(before);
    expect([...inPageOrder(root.querySelector("tbody")!)]).toEqual(nodes);
  });

  it("shows a row left out to whoever goes to a comment's words there, and clears the filter that hid it", () => {
    const root = draw(table(HOSTS));
    const text = drawnText(root);
    type(root, "web");
    const start = text.page.text.indexOf("5672");
    const [range] = rangesOf(text, { start, end: start + 4 });
    const at = range!.startContainer.parentElement!;
    expect(isLeftOut(at)).toBe(true);
    showRow(at);
    expect([isLeftOut(at), field(root).value, left(root).length]).toEqual([false, "", 12]);
    // One that's there already leaves the filter be.
    type(root, "queue");
    showRow(at);
    expect(field(root).value).toBe("queue");
    // As a comment's own words are gone to.
    type(root, "web");
    goTo(text, { start, end: start + 4 });
    expect([isLeftOut(at), document.activeElement]).toEqual([false, at.closest("td")]);
    // On several rows, of which the first is there: all of them.
    type(root, "queue");
    goTo(text, { start, end: text.page.text.indexOf("9200") + 4 });
    expect([field(root).value, left(root).length]).toEqual(["", 12]);
  });

  it("takes no words from rows left out between those chosen", () => {
    const root = draw(table(HOSTS));
    const cell = (row: number) => root.querySelectorAll("tbody tr")[row]!.children[0]!;
    const range = document.createRange();
    range.setStart(cell(0), 0);
    range.setEnd(cell(1), 1);
    const text = drawnText(root);
    expect([isApart(text, range), skipsRows(text, range)]).toEqual([false, false]);
    range.setEnd(cell(5), 1); // web to Ledger, with those between out of sight
    expect(placeOf(text, range)).not.toBeNull();
    type(root, "e");
    expect(left(root)).toEqual(["web", "cache", "onetwo", "Ledger", "queue", "search", "ssh keys"]);
    expect([isApart(text, range), skipsRows(text, range), placeOf(text, range)]).toEqual([true, true, null]);
  });
});
