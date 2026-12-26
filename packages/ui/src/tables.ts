import type { Node } from "commonmark";
import { linesOf, pageTree, reading } from "./blocks.js";
import type { Change, Formatted, Range } from "./format.js";

// The table a cursor is in, and changes to its rows, columns and alignment, as plain text changes.
// Nothing here knows CodeMirror (table-tools.ts shows the buttons), so each is tested on strings.
//
// Which lines are a table, and what its cells are, is the page view's own parse's answer
// (`pageTree`). It gives a table's lines but not its cells' places, so those are read from each line
// as src/core/gfm.ts reads them (`cellsOf` there). A change is used only if the page view then reads
// the table as it was with that change made to its cells, and the rest of the page as it was.
// Only the edit chunk imports this.

export type Align = "left" | "center" | "right" | null;
export type TableOp =
  | "row-above" | "row-below" | "row-up" | "row-down" | "row-delete"
  | "column-before" | "column-after" | "column-back" | "column-on" | "column-delete"
  | "align-left" | "align-center" | "align-right";

/** A table's line, as offsets into the text and what's between them. */
interface Line {
  /** Where its container's prefix ends: a quote's marks, a list item's indent. */
  start: number;
  prefix: string;
  /** Each cell as written, padding and all; without the pipes around it. */
  cells: string[];
  /** Whether a pipe stands before the first cell, and after the last. */
  open: boolean;
  close: boolean;
  /** The whitespace after all of it. */
  rest: string;
}

/** Where a cursor is in a table. Row 0 is the header, 1 the delimiter row; the rest are the body. */
export interface Cell {
  row: number;
  column: number;
}

export interface Table {
  /** Its first line, from 1. */
  first: number;
  lines: Line[];
  align: Align[];
  /** The page's tree, and the table in it. */
  tree: Node;
  node: Node;
}

const TABLE = /^<div class="dw-table-scroll"><table>/;
const children = (n: Node | null | undefined): Node[] => {
  const out: Node[] = [];
  for (let c = n?.firstChild ?? null; c; c = c.next) out.push(c);
  return out;
};

/** A table's rows of cells: the header, then the body's. */
export const rowsOf = (table: Node) => children(table).flatMap(children).map(children);
/** What each cell holds, as the page view reads it. */
const gridOf = (t: Table) => rowsOf(t.node).map((cells) => cells.map((cell) => children(cell).map((n) => reading(n)).join("")));
const alignOf = (cell: Node): Align => (/^<th class="dw-align-(left|center|right)">/.exec(cell.onEnter ?? "")?.[1] as Align) ?? null;

/** A page's tables and the lines each is on, remembered for the text last asked about: a cursor moves more than the text changes. */
let last: { doc: string; tree: Node; tables: { node: Node; first: number; last: number }[] } | null = null;
function tablesOf(doc: string) {
  if (last?.doc === doc) return last;
  const tree = pageTree(doc);
  const tables = [];
  const walker = tree.walker();
  for (let e = walker.next(); e; e = walker.next()) {
    if (!e.entering || !TABLE.test(e.node.onEnter ?? "")) continue;
    const at = linesOf(e.node);
    if (at) tables.push({ node: e.node, first: at[0], last: at[1] });
  }
  return (last = { doc, tree, tables });
}

/**
 * A line's own text's start. Quote marks and whitespace stand before it; on the line that starts
 * `items` list items, their markers too. (A row can't start with a `>`: that would be a quote.)
 */
function textStart(line: string, items: number): number {
  const marker = /[ \t>]*(?:[-*+]|\d{1,9}[.)])/y;
  let at = 0;
  for (let i = 0; i < items; i++) {
    marker.lastIndex = at;
    if (!marker.test(line)) return at;
    at = marker.lastIndex;
  }
  // Then what `cellsOf` trims, such as a no-break space.
  return at + /^[ \t>]*\s*/.exec(line.slice(at))![0].length;
}

/** A row's cells, as src/core/gfm.ts splits them: outer pipes optional, `\|` a pipe inside a cell. */
function splitRow(line: string, items: number, offset: number): Line {
  const at = textStart(line, items);
  const text = line.slice(at).trimEnd();
  const open = text.startsWith("|");
  let inner = open ? text.slice(1) : text;
  const close = inner.endsWith("|") && !inner.endsWith("\\|");
  if (close) inner = inner.slice(0, -1);
  return { start: offset + at, prefix: line.slice(0, at), cells: inner.split(/(?<!\\)\|/), open, close, rest: line.slice(at + text.length) };
}

/** The line with both its outer pipes, before a change: a blank cell can only be first or last inside them. */
function piped(l: Line): Line {
  const cells = [...l.cells];
  if (!l.open) cells[0] = ` ${cells[0]}`;
  if (!l.close) cells.push(`${cells.pop()!.trimEnd()} `);
  return { ...l, cells, open: true, close: true, rest: l.close ? l.rest : "" };
}

/** What a line holds after its prefix. */
const write = (l: Line) => `${l.open ? "|" : ""}${l.cells.join("|")}${l.close ? "|" : ""}${l.rest}`;

/**
 * The table at `pos`, and the cell; null where there's none, or where what it is isn't sure: its
 * lines aren't a header, a delimiter row and the rows the page shows (a Docusaurus box's `:::` ends
 * right under it, say), or its last is a heading's underline too (`===`).
 */
export function tableAt(doc: string, pos: number): { table: Table; cell: Cell } | null {
  const { tree, tables } = tablesOf(doc);
  let line = 1;
  for (let i = doc.indexOf("\n"); i >= 0 && i < pos; i = doc.indexOf("\n", i + 1)) line++;
  const found = tables.find((t) => t.first <= line && line <= t.last);
  if (!found) return null;
  const { node, first } = found;
  const source = doc.split("\n");
  const rows = rowsOf(node);
  const columns = rows[0]!.length;
  // List items that start on the header's line.
  let items = 0;
  for (let p = node.parent; p; p = p.parent) if (p.type === "item" && linesOf(p)?.[0] === first) items++;
  let offset = 0;
  for (let i = 0; i < first - 1; i++) offset += source[i]!.length + 1;
  const lines = source.slice(first - 1, found.last).map((text, i) => {
    const l = splitRow(text, i === 0 ? items : 0, offset);
    offset += text.length + 1;
    return l;
  });
  const [header, delimiter] = lines;
  if (lines.length !== rows.length + 1 || header!.cells.length !== columns || delimiter!.cells.length !== columns) return null;
  const end = lines.at(-1)!;
  if (lines.length > 2 && !end.open && /^(?:=+|-+)$/.test(end.cells.join("|").trim())) return null;
  const row = line - first;
  return {
    table: { first, lines, align: rows[0]!.map(alignOf), tree, node },
    cell: { row, column: Math.min(cellAt(lines[row]!, pos), columns - 1) },
  };
}

/** The offsets of a line's cell, between its pipes. */
function cellRange(l: Line, column: number): Range {
  let from = l.start + (l.open ? 1 : 0);
  for (let i = 0; i < column; i++) from += l.cells[i]!.length + 1;
  return { from, to: from + l.cells[column]!.length };
}

function cellAt(l: Line, pos: number): number {
  let at = 0;
  while (at < l.cells.length - 1 && cellRange(l, at).to < pos) at++;
  return at;
}

/** A cell's text, to select it; a blank one's place to type, a space in. */
function cellText(l: Line, column: number): Range {
  const { from, to } = cellRange(l, column);
  const raw = l.cells[column]!;
  if (!raw.trim()) return { from: Math.min(from + 1, to), to: Math.min(from + 1, to) };
  return { from: from + raw.length - raw.trimStart().length, to: to - (raw.length - raw.trimEnd().length) };
}

/** The cell after (or before) this one, past the delimiter row; null past the table's end (or start). */
export function nextCell(table: Table, cell: Cell, step: 1 | -1): Range | null {
  const cellsIn = (row: number) => Math.min(table.lines[row]!.cells.length, table.align.length);
  let { row, column } = cell;
  // From the delimiter row, on to the first cell under it, or back to the last one over it.
  if (row === 1) column = step === 1 ? cellsIn(1) : 0;
  column += step;
  while (column < 0 || column >= cellsIn(row)) {
    row += step;
    if (row === 1) row += step;
    if (row < 0 || row >= table.lines.length) return null;
    column = step === 1 ? 0 : cellsIn(row) - 1;
  }
  return cellText(table.lines[row]!, column);
}

/** What an operation does to rows or columns: put a blank one at `at`, take out the one there, or swap it with the next. */
type Step = { what: "insert" | "remove" | "swap"; at: number };
type Edit = { on: "rows" | "columns"; what: Step["what"]; at: number } | { on: "align"; what: "set"; at: number; align: Align };

function applied<T>(list: readonly T[], { what, at }: Step, blank: () => T): T[] {
  const out = [...list];
  if (what === "insert") out.splice(at, 0, blank());
  else if (what === "remove") out.splice(at, 1);
  else [out[at], out[at + 1]] = [out[at + 1]!, out[at]!];
  return out;
}

/**
 * What `op` does at `cell`, and the cell the cursor is in after; null where it can't. The header
 * stays the first row (a table has one), so it can't move or go, and nothing goes above it. `at` a
 * row is its place in the body.
 */
function editFor(table: Table, cell: Cell, op: TableOp): { edit: Edit; to: Cell } | null {
  const { row, column } = cell;
  const at = row - 2;
  const [rows, columns] = [table.lines.length - 2, table.align.length];
  const inBody = row >= 2;
  const line = (what: Step["what"], at: number, to: number) => ({ edit: { on: "rows" as const, what, at }, to: { row: to, column } });
  const across = (what: Step["what"], at: number, to: number) => ({ edit: { on: "columns" as const, what, at }, to: { row, column: to } });
  switch (op) {
    case "row-above":
      return inBody ? line("insert", at, row) : null;
    case "row-below":
      return inBody ? line("insert", at + 1, row + 1) : line("insert", 0, 2);
    case "row-up":
      return inBody && at > 0 ? line("swap", at - 1, row - 1) : null;
    case "row-down":
      return inBody && at < rows - 1 ? line("swap", at, row + 1) : null;
    case "row-delete":
      return inBody ? line("remove", at, at < rows - 1 ? row : rows > 1 ? row - 1 : 0) : null;
    case "column-before":
      return across("insert", column, column);
    case "column-after":
      return across("insert", column + 1, column + 1);
    case "column-back":
      return column > 0 ? across("swap", column - 1, column - 1) : null;
    case "column-on":
      return column < columns - 1 ? across("swap", column, column + 1) : null;
    case "column-delete":
      return columns > 1 ? across("remove", column, Math.min(column, columns - 2)) : null;
    default: {
      const align = op.slice("align-".length) as Align;
      return { edit: { on: "align", what: "set", at: column, align: table.align[column] === align ? null : align }, to: cell };
    }
  }
}

export const canEdit = (table: Table, cell: Cell, op: TableOp): boolean => editFor(table, cell, op) !== null;

const BLANK = "  ";

/** One line's cells with a column step made. A short row's missing cells are blank, so it stays short where it can. */
function columnStep(l: Line, step: Step, columns: number, blank: string): Line {
  const { what, at } = step;
  const have = l.cells.length;
  if (what === "insert" ? have < at || (have === at && have < columns) : have <= at) return l;
  const line = piped(l);
  if (what === "swap" && have === at + 1) line.cells.push(blank);
  const cells = applied(line.cells, step, () => blank);
  return { ...line, cells: cells.length ? cells : [blank] };
}

/** A delimiter cell set to `align`, as wide as it was (three at least), its padding kept. */
function delimiterCell(raw: string, align: Align): string {
  const bar = raw.trim();
  const width = Math.max(3, bar.length);
  const [left, right] = [align === "left" || align === "center" ? ":" : "", align === "right" || align === "center" ? ":" : ""];
  return raw.replace(bar, left + "-".repeat(width - left.length - right.length) + right);
}

/** The change from `doc[from, to)` to `insert`, less what's the same at both ends. */
function narrowed(doc: string, from: number, to: number, insert: string): Change {
  let end = insert.length;
  while (from < to && end > 0 && doc[to - 1] === insert[end - 1]) to--, end--;
  let start = 0;
  while (from < to && start < end && doc[from] === insert[start]) from++, start++;
  return { from, to, insert: insert.slice(start, end) };
}

/** Makes `op` at the cursor's cell; null where it can't, or where the page wouldn't then read as it should. */
export function editTable(doc: string, pos: number, op: TableOp): Formatted | null {
  const found = tableAt(doc, pos);
  const planned = found && editFor(found.table, found.cell, op);
  if (!planned) return null;
  const { table, cell } = found;
  const { edit, to } = planned;
  const columns = table.align.length;
  let { lines } = table;
  let align = [...table.align];
  let [header, ...body] = gridOf(table) as [string[], ...string[][]];
  if (edit.what === "set") {
    align[edit.at] = edit.align;
    lines = lines.map((l, i) => (i === 1 ? { ...l, cells: l.cells.map((c, j) => (j === edit.at ? delimiterCell(c, edit.align) : c)) } : l));
  } else if (edit.on === "rows") {
    const [head, delimiter, ...rest] = lines as [Line, Line, ...Line[]];
    const blank = (): Line => ({ start: 0, prefix: delimiter.prefix, cells: Array<string>(columns).fill(BLANK), open: true, close: true, rest: "" });
    const moved = applied(rest, edit, blank);
    // A row swapped takes its text, not what its line starts with.
    if (edit.what === "swap") for (const i of [edit.at, edit.at + 1]) moved[i] = { ...moved[i]!, prefix: rest[i]!.prefix };
    lines = [head, delimiter, ...moved];
    body = applied(body, edit, () => Array<string>(columns).fill(""));
  } else {
    lines = lines.map((l, i) => columnStep(l, edit, columns, i === 1 ? " --- " : BLANK));
    align = applied(align, edit, () => null);
    [header, ...body] = [header, ...body].map((cells) => applied(cells, edit, () => "")) as [string[], ...string[][]];
  }
  const start = table.lines[0]!.start;
  const written = (lines: readonly Line[]) => lines.map((l, i) => (i === 0 ? "" : l.prefix) + write(l)).join("\n");
  const insert = written(lines);
  const end = start + written(table.lines).length;
  const change = narrowed(doc, start, end, insert);
  const text = doc.slice(0, change.from) + change.insert + doc.slice(change.to);
  // Read again, the table is the old one with the change made, and the rest of the page is as it was.
  const next = tableAt(text, start);
  if (!next || JSON.stringify([next.table.align, gridOf(next.table)]) !== JSON.stringify([align, [header, ...body]])) return null;
  if (reading(next.table.tree, next.table.node) !== reading(table.tree, table.node)) return null;
  return { change, selection: selectionIn(table, cell, next.table, to, pos, edit), text };
}

/** The cursor after an edit: where it was in its cell when that's still there, else the new cell's text. */
function selectionIn(table: Table, cell: Cell, next: Table, to: Cell, pos: number, edit: Edit): Range {
  const line = next.lines[to.row]!;
  const column = Math.min(to.column, line.cells.length - 1);
  const range = cellRange(line, column);
  if (edit.what === "set" || edit.what === "swap") {
    const was = table.lines[cell.row]!;
    const at = pos - cellRange(was, Math.min(cell.column, was.cells.length - 1)).from;
    const kept = Math.min(Math.max(range.from + at, range.from), range.to);
    return { from: kept, to: kept };
  }
  const { from } = cellText(line, column);
  return { from, to: from };
}
