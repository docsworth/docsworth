import type { Node } from "commonmark";
import { asBlock, pageTree, reading, withWord } from "./blocks.js";
import { type Formatted, lineEnd } from "./format.js";
import { rowsOf, tableAt } from "./tables.js";

// Cells copied from a spreadsheet, as a Markdown table: from the clipboard's plain text, which is a
// line for each row with a tab between its cells. What else has tabs in it (code, a list from a
// word processor) stays text. Only the edit chunk imports this.

/** Past this, a table is text: the page is read again at each key, here and in the preview. */
export const MAX_CELLS = 5000;

/**
 * The text's lines, split at tabs. `quoted`: a cell that holds a line break or a tab is in quotes,
 * those in it doubled, as spreadsheets copy one. Any other quote is the cell's own.
 */
function split(text: string, quoted: boolean): string[][] {
  const rows: string[][] = [[]];
  const cell = quoted ? /"([^"]*(?:""[^"]*)*)"(?=[\t\n]|$)|[^\t\n]*/y : /[^\t\n]*/y;
  for (let at = 0; at <= text.length; at = cell.lastIndex + 1) {
    cell.lastIndex = at;
    let m = cell.exec(text)!;
    if (m[1] !== undefined && !/[\t\n]/.test(m[1])) {
      const plain = /[^\t\n]*/y;
      plain.lastIndex = at;
      m = plain.exec(text)!;
    }
    rows.at(-1)!.push(m[1] === undefined ? m[0] : m[1].replaceAll('""', '"'));
    cell.lastIndex = at + m[0].length;
    if (text[cell.lastIndex] === "\n") rows.push([]);
  }
  return rows;
}

const even = (rows: string[][]) => rows.every((r) => r.length === rows[0]!.length);

/** What starts a line that's in a list, as a word processor copies one, or in a Markdown table. */
const LISTED = /^(?:[•◦▪‣·o§*+–-]|\(?(?:\d+|[a-z]|[ivx]+)[.)]|\|.*)$/i;
/** Signs that a line is code: how a cell ends, how one after the first starts, or a directive. */
const isCode = (cells: string[]) => cells.some((c, i) => /[;{}]$/.test(c) || (i > 0 && /^(?:\/\/|\/\*|# |-- |[:+?]?=)/.test(c))) || /^#[a-z]+ /.test(cells[0]!);

/** The rows of cells in `text`, if that's what it is. Narrow: whatever it doesn't take stays as it was. */
export function cellsIn(text: string): string[][] | null {
  const lines = text.replace(/\r\n?/g, "\n").replace(/\n$/, "");
  if (!lines.includes("\t") || !lines.includes("\n") || lines.split("\t").length > MAX_CELLS) return null;
  const rows = [true, false].map((quoted) => split(lines, quoted)).find(even);
  if (!rows || rows.length < 2 || rows[0]!.length < 2 || rows.length * rows[0]!.length > MAX_CELLS) return null;
  const trimmed = rows.map((r) => r.map(plain));
  if (trimmed.every((r) => r[0] === "") || trimmed.every((r) => LISTED.test(r[0]!)) || trimmed.every(isCode)) return null;
  return trimmed;
}

/** A cell as a table can hold it: the spaces at each of its lines' ends go, as they do when one is read. */
const plain = (cell: string) =>
  cell
    .split("\n")
    .map((line) => line.replaceAll("\t", " ").trim())
    .join("\n")
    .trim();

/** A line break in a cell: a tag every Markdown reader takes, and a space, for one that shows no tag. */
const BREAK = "<br /> ";
const PUNCTUATION = /[!-/:-@[-`{-~]/;

/** `cell` with what Markdown would read in it escaped, and nothing else; an address stays whole, so it links. */
function escaped(cell: string): string {
  const twice = (mark: string) => cell.indexOf(mark) !== cell.lastIndexOf(mark);
  const closed = cell.lastIndexOf("]");
  const word = (c: string | undefined) => c !== undefined && /[\p{L}\p{N}]/u.test(c);
  return cell.replace(/(?<![a-z])https?:\/\/[^\s<]*|(?<![^\s*_~(])www\.[^\s<]*|(?<![a-z0-9])mailto:[^\s<]*|[\\*_~`[<&|]/gi, (m, at: number) => {
    const [before, after] = [cell[at - 1], cell[at + 1]];
    if (m.length > 1) return m.replaceAll("|", "\\|");
    if (m === "|") return "\\|";
    if (m === "\\") return after !== undefined && (after === "\n" || PUNCTUATION.test(after)) ? "\\\\" : m;
    if (m === "[") return at < closed ? "\\[" : m;
    if (m === "<") return after !== undefined && /[a-z/!?]/i.test(after) ? "\\<" : m;
    if (m === "&") return /^&#?\w+;/.test(cell.slice(at, at + 40)) ? "\\&" : m;
    // A mark needs another to pair with, and stands for itself inside a word (`_`) or between spaces.
    if (!twice(m) || (m === "_" && word(before) && word(after)) || (m === "*" && !/\S/.test((before ?? " ") + (after ?? " ")))) return m;
    return `\\${m}`;
  });
}

/** Every punctuation mark escaped: always read as it was, and links nothing. */
const literal = (cell: string) => cell.replace(new RegExp(PUNCTUATION, "g"), "\\$&");

/** A cell's text as it's read back: its words and code, and a line break for each `<br />`. */
function textOf(cell: Node): string {
  let out = "";
  const walker = cell.walker();
  for (let e = walker.next(); e; e = walker.next()) {
    if (!e.entering) continue;
    if (e.node.type === "text" || e.node.type === "code") out += e.node.literal ?? "";
    else if (e.node.type === "html_inline" && e.node.literal === "<br />") out += "\n";
  }
  return plain(out);
}

const written = (cell: string) => cell.replaceAll("\n", BREAK);

/** A cell as Markdown: what reads back as it was. */
function markdownOf(cell: string): string {
  const neat = written(escaped(cell));
  if (!PUNCTUATION.test(cell)) return neat;
  const alone = tableAt(`| ${neat} |\n| --- |`, 0);
  return alone && textOf(rowsOf(alone.table.node)[0]![0]!) === cell ? neat : written(literal(cell));
}

/** The lines of a table of `rows`, the first its header. */
export function tableOf(rows: readonly (readonly string[])[]): string[] {
  const line = (cells: readonly string[]) => `| ${cells.join(" | ")} |`;
  const [header, ...body] = rows.map((cells) => line(cells.map(markdownOf)));
  return [header!, line(rows[0]!.map(() => "---")), ...body];
}

/**
 * The table `cells` make in place of `doc[from, to)`, where they've just been pasted as text; null where they stay
 * that: in a table, before other text on a line, or where the page wouldn't then show that table and all
 * the rest as it was (in code, between a paragraph's lines).
 */
export function pastedTable(doc: string, from: number, to: number, cells: readonly (readonly string[])[]): Formatted | null {
  const without = doc.slice(0, from) + doc.slice(to);
  if (doc.slice(to, lineEnd(doc, to)).trim() || tableAt(without, from)) return null;
  const { change, text, starts } = asBlock(doc, from, to, tableOf(cells));
  const table = tableAt(text, starts[0]!)?.table;
  if (!table || JSON.stringify(rowsOf(table.node).map((row) => row.map(textOf))) !== JSON.stringify(cells)) return null;
  const rest = reading(table.tree, table.node);
  if (rest !== reading(pageTree(without)) && rest !== withWord(without, from)) return null;
  const end = lineEnd(text, starts.at(-1)!);
  return { change, text, selection: { from: end, to: end } };
}
