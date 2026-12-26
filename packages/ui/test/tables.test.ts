import { describe, expect, it } from "vitest";
import { renderMarkdown } from "../src/markdown.js";
import { canEdit, editTable, nextCell, tableAt, type TableOp } from "../src/tables.js";

// Changes to a table from the editor, as text. What a table reads as, before and after, is taken
// from the HTML the page view shows, and what each change should do to it is written out again here.

const render = (md: string) => renderMarkdown(md, { pagePath: "kb/a.md", pageIds: new Map([["kb/x.md", "x"]]) });

/** Runs `op` with the cursor at `‸` in `marked`; the text after, its cursor marked the same way. */
function run(op: TableOp, marked: string): string | null {
  const pos = marked.indexOf("‸");
  const r = editTable(marked.replace("‸", ""), pos, op);
  return r && `${r.text.slice(0, r.selection.from)}‸${r.text.slice(r.selection.to)}`;
}

const T = "| a | b |\n| --- | :-: |\n| 1‸ | 2 |\n| 3 | 4 |\n";

describe("a table's rows and columns", () => {
  it.each<[TableOp, string]>([
    ["row-above", "| a | b |\n| --- | :-: |\n| ‸ |  |\n| 1 | 2 |\n| 3 | 4 |\n"],
    ["row-below", "| a | b |\n| --- | :-: |\n| 1 | 2 |\n| ‸ |  |\n| 3 | 4 |\n"],
    ["row-down", "| a | b |\n| --- | :-: |\n| 3 | 4 |\n| 1‸ | 2 |\n"],
    ["row-delete", "| a | b |\n| --- | :-: |\n| ‸3 | 4 |\n"],
    ["column-before", "|  | a | b |\n| --- | --- | :-: |\n| ‸ | 1 | 2 |\n|  | 3 | 4 |\n"],
    ["column-after", "| a |  | b |\n| --- | --- | :-: |\n| 1 | ‸ | 2 |\n| 3 |  | 4 |\n"],
    ["column-on", "| b | a |\n| :-: | --- |\n| 2 | 1‸ |\n| 4 | 3 |\n"],
    ["column-delete", "| b |\n| :-: |\n| ‸2 |\n| 4 |\n"],
    ["align-left", "| a | b |\n| :-- | :-: |\n| 1‸ | 2 |\n| 3 | 4 |\n"],
    ["align-center", "| a | b |\n| :-: | :-: |\n| 1‸ | 2 |\n| 3 | 4 |\n"],
    ["align-right", "| a | b |\n| --: | :-: |\n| 1‸ | 2 |\n| 3 | 4 |\n"],
  ])("%s", (op, after) => expect(run(op, T)).toBe(after));

  it("moves a row up, and a column back", () => {
    expect(run("row-up", "| a |\n| - |\n| 1 |\n| 2‸ |")).toBe("| a |\n| - |\n| 2‸ |\n| 1 |");
    expect(run("column-back", "| a | b |\n| - | - |\n| 1 | 2‸ |")).toBe("| b | a |\n| - | - |\n| 2‸ | 1 |");
  });

  it("clears an alignment that's asked for again, and keeps the delimiter's width", () => {
    expect(run("align-center", "| a‸ |\n| :-----: |\n")).toBe("| a‸ |\n| ------- |\n");
    expect(run("align-right", "| a‸ |\n|-|\n")).toBe("| a‸ |\n|--:|\n");
  });

  it("does nothing to the header but add a row under it, and keeps the last column", () => {
    const header = "| a‸ |\n| --- |\n| 1 |\n";
    for (const op of ["row-above", "row-up", "row-down", "row-delete", "column-delete", "column-back", "column-on"] as const) {
      expect(run(op, header), op).toBeNull();
      const at = tableAt(header.replace("‸", ""), 3)!;
      expect(canEdit(at.table, at.cell, op), op).toBe(false);
    }
    expect(run("row-below", header)).toBe("| a |\n| --- |\n| ‸ |\n| 1 |\n");
    // The delimiter row counts as the header's.
    expect(run("row-below", "| a |\n| -‸-- |\n| 1 |\n")).toBe("| a |\n| --- |\n| ‸ |\n| 1 |\n");
    expect(run("row-up", "| a |\n| --- |\n| 1‸ |\n")).toBeNull();
    expect(run("row-down", "| a |\n| --- |\n| 1‸ |\n")).toBeNull();
  });

  it("deletes the only row, and the last", () => {
    expect(run("row-delete", "| a |\n| --- |\n| 1‸ |")).toBe("| ‸a |\n| --- |");
    expect(run("row-delete", "| a |\n| --- |\n| 1 |\n| 2‸ |\n\nx")).toBe("| a |\n| --- |\n| ‸1 |\n\nx");
  });

  it("gives a line outer pipes only when it changes, and leaves a short row short", () => {
    expect(run("column-before", "a‸ | b\n--- | ---\n1 | 2\n")).toBe("| ‸ | a | b |\n| --- | --- | --- |\n|  | 1 | 2 |\n");
    expect(run("column-after", "| a | b‸ |\n| - | - |\none\n")).toBe("| a | b | ‸ |\n| - | - | --- |\none\n");
    // The cell that moves past a short row's end takes a blank one's place.
    expect(run("column-on", "| a‸ | b |\n| - | - |\none\n")).toBe("| b | a‸ |\n| - | - |\n|  | one |\n");
    // Cells past the header's stay past it.
    expect(run("column-after", "| a‸ |\n| - |\n| 1 | past |\n")).toBe("| a | ‸ |\n| - | --- |\n| 1 |  | past |\n");
  });

  it("works in a list, in a quote, and where the table starts a list item", () => {
    expect(run("row-below", "- x\n\n  | a |\n  | - |\n  | 1‸ |\n")).toBe("- x\n\n  | a |\n  | - |\n  | 1 |\n  | ‸ |\n");
    expect(run("row-below", "> | a |\n> | - |\n> | 1‸ |\n")).toBe("> | a |\n> | - |\n> | 1 |\n> | ‸ |\n");
    expect(run("column-before", "> 1. - | a‸ |\n>      | - |\n")).toBe("> 1. - | ‸ | a |\n>      | --- | - |\n");
    expect(run("row-down", ">| a |\n>| - |\n>| 1‸ |\n>   | 2 |\n")).toBe(">| a |\n>| - |\n>| 2 |\n>   | 1‸ |\n");
  });
});

describe("where a table isn't sure, or isn't one", () => {
  it.each([
    ["prose", "a | b‸\n"],
    ["a table in a fence", "```\n| a‸ |\n| - |\n```\n"],
    ["indented code", "x\n\n    | a‸ |\n    | - |\n"],
    ["the line under one", "| a |\n| - |\n\n‸x\n"],
    ["a line taken lazily into a quote", "> | a |\n> | - |\n> | 1 |\n| 2‸ |\n"],
  ])("finds none in %s", (_name, marked) => expect(tableAt(marked.replace("‸", ""), marked.indexOf("‸"))).toBeNull());

  it("leaves one alone whose last line ends a Docusaurus box, or is a heading's underline", () => {
    for (const md of [":::note\n\n| a |\n| - |\n| 1 |\n:::\n", "| a |\n| - |\n| 1 |\n===\n", "| a |\n| - |\n| 1 |\n--\n"]) {
      expect(render(md), md).toContain("<td>1</td>");
      expect(tableAt(md, md.indexOf("1")), md).toBeNull();
    }
    // With a pipe before it, the last is a row like any other.
    expect(tableAt("| a |\n| - |\n| 1 |\n| === |\n", 15)).not.toBeNull();
  });

  it("changes nothing where the page wouldn't read as it should", () => {
    // A page shows at most as many cells as it has characters: one more column here is past that,
    // and the whole table would become text.
    const table = `|${"a|".repeat(10)}\n|${"-|".repeat(10)}\n${"b\n".repeat(50)}`;
    const cells = 10 * 51;
    const md = `${table}\n${"x".repeat(cells - table.length)}`;
    expect(render(md)).toContain("<table>");
    expect(tableAt(md, 1)).not.toBeNull();
    const end = table.indexOf("\n") - 1;
    expect(editTable(md, end, "align-left")).not.toBeNull();
    expect(editTable(md, end, "column-after")).toBeNull();
    // Another table is what goes past it when this one's long row is deleted.
    const two = `| a |\n| - |\n| ${"y".repeat(200)} |\n| 1 |\n\n${table}\n`;
    const both = `${two}${"x".repeat(cells + 3 - two.length + 100)}`;
    expect(render(both).match(/<table>/g)).toHaveLength(2);
    expect(render(both.replace(/\| y+ \|\n/, "")).match(/<table>/g)).toHaveLength(1);
    expect(editTable(both, both.indexOf("yy"), "row-delete")).toBeNull();
    expect(editTable(both, both.indexOf("| 1") + 2, "row-delete")).not.toBeNull();
    // Here the header left would be the delimiter row of the line above it.
    const dashes = "Above\n| a | -- |\n| - | - |\n| 1 | 2 |\n";
    expect(editTable(dashes, dashes.indexOf("a |"), "column-delete")).toBeNull();
    expect(editTable(dashes, dashes.indexOf("--"), "column-delete")).not.toBeNull();
  });
});

describe("the next cell", () => {
  const go = (marked: string, step: 1 | -1) => {
    const doc = marked.replace("‸", "");
    const at = tableAt(doc, marked.indexOf("‸"))!;
    const r = nextCell(at.table, at.cell, step);
    return r && `${doc.slice(0, r.from)}[${doc.slice(r.from, r.to)}]${doc.slice(r.to)}`;
  };
  it("selects its text, over the delimiter row and to the next line", () => {
    expect(go("| a‸ | b |\n| - | - |\n| 1 | 2 |", 1)).toBe("| a | [b] |\n| - | - |\n| 1 | 2 |");
    expect(go("| a | b‸ |\n| - | - |\n| 1 | 2 |", 1)).toBe("| a | b |\n| - | - |\n| [1] | 2 |");
    expect(go("| a | b |\n| - | - |\n| 1‸ | 2 |", -1)).toBe("| a | [b] |\n| - | - |\n| 1 | 2 |");
    expect(go("| a |\n| -‸ |\n| 1 |", 1)).toBe("| a |\n| - |\n| [1] |");
    expect(go("| a |\n| -‸ |\n| 1 |", -1)).toBe("| [a] |\n| - |\n| 1 |");
  });
  it("puts the cursor in a blank one, and passes over cells past the header's", () => {
    expect(go("| a‸ |  |\n| - | - |", 1)).toBe("| a | [] |\n| - | - |");
    expect(go("| a |\n| - |\n| 1‸ | past |\n| 2 |", 1)).toBe("| a |\n| - |\n| 1 | past |\n| [2] |");
  });
  it("is none past the last, or before the first", () => {
    expect(go("| a |\n| - |\n| 1‸ |", 1)).toBeNull();
    expect(go("| a‸ |\n| - |\n| 1 |", -1)).toBeNull();
  });
});

// ---- Over random tables ----

function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const PIECES = ["a", "B2", " ", "\\|", "`x\\|y`", "\\\\", "\\", "`", "*b*", "**", "_c_", "[l](./x.md)", "[r]", "é", "\u00a0", "<b>", "<br />", "&amp;", "~~s~~", "https://x.dev/_a_", ":--", "---", "===", "#", "🙂"];
/** What stands before a table's first line, its other lines, and around it. */
const PLACES: { first: string; rest: string; before: string }[] = [
  { first: "", rest: "", before: "" },
  { first: "", rest: "", before: "# Title\n\nSome text.\n\n" },
  { first: "", rest: "", before: "a paragraph right above\n" },
  { first: "  ", rest: "   ", before: "" },
  { first: "- ", rest: "  ", before: "- one\n" },
  { first: "  ", rest: "  ", before: "- one\n\n" },
  { first: "10. ", rest: "    ", before: "" },
  { first: "- - ", rest: "    ", before: "" },
  { first: "> ", rest: "> ", before: "" },
  { first: ">", rest: ">  ", before: "> text\n>\n" },
  { first: "> ", rest: "> ", before: "> [!TIP]\n" },
  { first: "> - ", rest: ">   ", before: "" },
  { first: "- > ", rest: "  > ", before: "" },
  { first: "", rest: "", before: ":::note\n\n" },
  { first: "", rest: "", before: "<details>\n<summary>S</summary>\n\n" },
];
const AFTER = ["", "\n", "\n\nmore | text\n", "\n\n[r]: https://x.dev/r\n", "\n> quoted\n", "\n- item\n", "\n# Next\n", "\n---\n", "\n```\ncode\n```\n", "\n\n| other |\n| --- |\n| t |\n"];

interface Made {
  before: string;
  table: string;
  after: string;
  /** Where each line's cells start, those the header has a column for; row 1 is the delimiter. */
  cells: number[][];
  columns: number;
  rows: number;
}

function make(r: () => number): Made {
  const pick = <X,>(xs: readonly X[]) => xs[Math.floor(r() * xs.length)]!;
  const place = pick(PLACES);
  const columns = 1 + Math.floor(r() * 4);
  const rows = Math.floor(r() * 5);
  const cell = () => Array.from({ length: Math.floor(r() * 4) }, () => pick(PIECES)).join("");
  let table = "";
  const cells: number[][] = [];
  const row = (texts: string[], prefix: string, bare: boolean) => {
    if (table) table += "\n";
    table += prefix;
    const starts: number[] = [];
    // Without outer pipes only where the line can't start a block of its own, or lose a cell.
    const open = !(bare && /^[aBé]/.test(texts[0]!) && texts.length > 1);
    const close = !(bare && texts.at(-1)!.trim() && !texts.at(-1)!.trimEnd().endsWith("|"));
    if (open) table += "|";
    texts.forEach((text, i) => {
      // A backslash right before a pipe would escape it.
      const pad = r() < 0.7 || text.endsWith("\\") ? " " : "";
      if (i > 0) table += "|";
      starts.push(place.before.length + table.length);
      table += (i === 0 && !open ? "" : pad) + text + pad;
    });
    if (close) table += "|" + (r() < 0.1 ? "  " : "");
    cells.push(starts.slice(0, columns));
  };
  // Right under a paragraph, a header of dashes would be that line's delimiter row.
  const under = !/(?:^|\n>?)\n$/.test(`\n${place.before}`);
  const header = Array.from({ length: columns }, cell).map((h) => (under && /^\s*:?-+:?\s*$/.test(h) ? "h" : h));
  row(header, place.first, r() < 0.2);
  row(Array.from({ length: columns }, () => pick(["-", "---", ":--", "--:", ":-:", ":------:"])), place.rest, false);
  for (let i = 0; i < rows; i++) row(Array.from({ length: r() < 0.6 ? columns : 1 + Math.floor(r() * (columns + 2)) }, cell), place.rest, r() < 0.2);
  // A quote's `>` right under a table in a quote is one more row of it.
  const after = pick(place.rest.includes(">") ? AFTER.filter((a) => !a.startsWith("\n>")) : AFTER);
  return { before: place.before, table, after, cells, columns, rows };
}

/** The first table in the page view's HTML: what's before it, its cells, their alignment, and what's after. */
function read(html: string) {
  const [whole] = /<div class="dw-table-scroll"><table>[^]*?<\/table><\/div>/.exec(html) ?? [];
  if (!whole) return null;
  const at = html.indexOf(whole);
  const grid = [...whole.matchAll(/<tr>\n([^]*?)\n<\/tr>/g)].map((m) => [...m[1]!.matchAll(/<t[hd](?: class="dw-align-(\w+)")?>([^]*?)<\/t[hd]>/g)].map((c) => ({ align: c[1] ?? null, text: c[2]! })));
  return { before: html.slice(0, at), after: html.slice(at + whole.length), align: grid[0]!.map((c) => c.align), grid: grid.map((row) => row.map((c) => c.text)) };
}

const OPS: TableOp[] = ["row-above", "row-below", "row-up", "row-down", "row-delete", "column-before", "column-after", "column-back", "column-on", "column-delete", "align-left", "align-center", "align-right"];

/** What each operation should do, on a table's cells (row 0 the header, 1 the delimiter row): the cells, their alignment, the cursor's row and column. Null where it isn't offered. */
function expected(op: TableOp, grid: string[][], align: (string | null)[], row: number, c: number) {
  const g = grid.map((cells) => [...cells]);
  const a = [...align];
  const b = row - 1; // the row's place in the grid, which has no delimiter row
  const swap = <X,>(xs: X[], i: number, j: number) => ([xs[i], xs[j]] = [xs[j]!, xs[i]!]);
  const blank = () => align.map(() => "");
  const body = row > 1;
  switch (op) {
    case "row-above":
      return body ? (g.splice(b, 0, blank()), { g, a, row, c }) : null;
    case "row-below":
      return g.splice(Math.max(b, 0) + 1, 0, blank()), { g, a, row: Math.max(row, 1) + 1, c };
    case "row-up":
      return body && b > 1 ? (swap(g, b, b - 1), { g, a, row: row - 1, c }) : null;
    case "row-down":
      return body && b < g.length - 1 ? (swap(g, b, b + 1), { g, a, row: row + 1, c }) : null;
    case "row-delete":
      return body ? (g.splice(b, 1), { g, a, row: g.length === 1 ? 0 : Math.min(row, g.length), c }) : null;
    case "column-before":
    case "column-after": {
      const at = op === "column-before" ? c : c + 1;
      for (const cells of g) cells.splice(at, 0, "");
      return a.splice(at, 0, null), { g, a, row, c: at };
    }
    case "column-back":
    case "column-on": {
      const to = op === "column-back" ? c - 1 : c + 1;
      if (to < 0 || to >= a.length) return null;
      for (const cells of g) swap(cells, c, to);
      return swap(a, c, to), { g, a, row, c: to };
    }
    case "column-delete":
      if (a.length === 1) return null;
      for (const cells of g) cells.splice(c, 1);
      return a.splice(c, 1), { g, a, row, c: Math.min(c, a.length - 1) };
    default: {
      const to = op.slice(6);
      a[c] = a[c] === to ? null : to;
      return { g, a, row, c };
    }
  }
}

describe("over random tables", () => {
  it("each operation does to the cells the page shows what it says, and leaves every other byte", { timeout: 60_000 }, () => {
    const seen = new Map<string, number>();
    for (let seed = 1; seed <= 1200; seed++) {
      const r = rng(seed);
      const made = make(r);
      const doc = made.before + made.table + made.after;
      const was = read(render(doc))!;
      const where = `seed ${seed}: ${JSON.stringify(doc)}`;
      expect(was?.grid.length, where).toBe(1 + made.rows);
      const row = Math.floor(r() * made.cells.length);
      const column = Math.floor(r() * made.cells[row]!.length);
      const pos = made.cells[row]![column]!;
      for (const op of OPS) {
        const at = `${where} ${op} at ${row},${column}`;
        const want = expected(op, was.grid, was.align, row, column);
        const got = editTable(doc, pos, op);
        const found = tableAt(doc, pos)!;
        expect(found?.cell, at).toEqual({ row, column });
        expect(canEdit(found.table, found.cell, op), at).toBe(want !== null);
        if (!want) {
          expect(got, at).toBeNull();
          continue;
        }
        expect(got, at).not.toBeNull();
        seen.set(op, (seen.get(op) ?? 0) + 1);
        const now = read(render(got!.text))!;
        expect({ grid: now.grid, align: now.align }, `${at} → ${JSON.stringify(got!.text)}`).toEqual({ grid: want.g, align: want.a });
        expect(now.before, at).toBe(was.before);
        expect(now.after, at).toBe(was.after);
        // Every byte outside the table's lines, and the change is what the text says it is.
        expect(got!.text.startsWith(made.before) && got!.text.endsWith(made.after), at).toBe(true);
        expect(got!.change.from >= made.before.length && got!.change.to <= made.before.length + made.table.length, at).toBe(true);
        expect(doc.slice(0, got!.change.from) + got!.change.insert + doc.slice(got!.change.to), at).toBe(got!.text);
        // The cursor is in the row and column it should be, or a short row's last cell.
        const cursor = tableAt(got!.text, got!.selection.from)!.cell;
        expect(cursor.row, at).toBe(want.row);
        expect(cursor.column, at).toBeLessThanOrEqual(want.c);
      }
    }
    // Each was reached, often.
    for (const op of OPS) expect(seen.get(op), op).toBeGreaterThan(200);
  });
});
