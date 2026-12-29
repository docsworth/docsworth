// A table of the page sorted by a column, in the page view alone. The rows move in the document, so
// that a screen reader, the Tab key and a selection go through them as they're seen; what they were is
// kept here, for whatever reads the page (page-words.ts) or prints it. No text is changed or added:
// each header gets a button with no text, labelled, and drawn by CSS.

interface Sorted {
  column: number;
  order: "ascending" | "descending";
  /** The body's nodes as the page has them, the space between its rows too. */
  nodes: readonly ChildNode[];
}
/** By the table's body. */
const sorted = new WeakMap<Element, Sorted>();

/** What `el` holds, in the page's order. */
export const inPageOrder = (el: Element): Iterable<ChildNode> => sorted.get(el)?.nodes ?? el.childNodes;

/** The row of a sorted table `node` is in, if any. Words in two of them may stand anywhere to each other. */
export function sortedRow(node: Node): Element | null {
  const row = (node.nodeType === 1 ? (node as Element) : node.parentElement)?.closest("tr") ?? null;
  return row?.parentElement && sorted.has(row.parentElement) ? row : null;
}

/** A cell with nothing in it, or a dash or "n/a" that says so. */
const BLANK = /^(?:[-\u2013\u2014]|n\/a)?$/i;
/** A sign, a currency, digits with a comma every three, a decimal part, and a unit: one word with no digit. */
const NUMBER = /^([-+\u2212]?)(\p{Sc}?)((?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?|\.\d+) ?([^\d\s]*)$/u;

/** How the cells of a column compare: as numbers where every one that isn't blank is one, of the same currency and unit; else as text, digits in it by value. */
export function comparer(cells: readonly string[]): (a: string, b: string) => number {
  const numbers = new Map<string, number>();
  let kind: string | undefined;
  for (const cell of cells) {
    if (BLANK.test(cell)) continue;
    const m = NUMBER.exec(cell);
    const its = m && `${m[2]} ${m[4]}`;
    if (!m || (kind ??= its!) !== its) {
      const text = new Intl.Collator(undefined, { numeric: true });
      return (a, b) => text.compare(a, b);
    }
    numbers.set(cell, Number(m[3]!.replaceAll(",", "")) * (m[1] === "-" || m[1] === "\u2212" ? -1 : 1));
  }
  return (a, b) => numbers.get(a)! - numbers.get(b)!;
}

/** What a cell shows, on one line: a line break in it is a space. */
export function cellText(cell: Element | undefined): string {
  if (!cell) return "";
  let text = cell.textContent ?? "";
  if (cell.querySelector("br")) {
    text = "";
    const read = (el: Element) => el.childNodes.forEach((n) => (n.nodeType === 1 ? ((n as Element).localName === "br" ? (text += " ") : read(n as Element)) : (text += n.textContent ?? "")));
    read(cell);
  }
  return text.replace(/\s+/g, " ").trim();
}

/** `rows` by their cell in `column`; blank ones last either way, equal ones as they were. */
function inOrder(rows: readonly Element[], column: number, order: Sorted["order"]): Element[] {
  const keyed = rows.map((row) => ({ row, cell: cellText(row.children[column]) }));
  const compare = comparer(keyed.map((k) => k.cell));
  const way = order === "ascending" ? 1 : -1;
  return keyed.sort((a, b) => Number(BLANK.test(a.cell)) - Number(BLANK.test(b.cell)) || (BLANK.test(a.cell) ? 0 : way * compare(a.cell, b.cell))).map((k) => k.row);
}

/** Puts `nodes` in `body` in that order, one by one: a page can hold more rows than a call takes arguments. A move takes the focus from what's in it. */
function put(body: Element, nodes: Iterable<ChildNode>): void {
  const focused = body.contains(document.activeElement) ? (document.activeElement as HTMLElement) : null;
  for (const n of [...nodes]) body.appendChild(n);
  focused?.focus({ preventScroll: true });
}

const headersOf = (table: Element) => [...(table.querySelector("thead > tr")?.children ?? [])];

/** A button in each header of each table under `root` that has rows to sort. */
export function addSorting(root: ParentNode): void {
  for (const table of root.querySelectorAll("table")) {
    if ((table.querySelector("tbody")?.children.length ?? 0) < 2) continue;
    for (const [i, th] of headersOf(table).entries()) {
      if (th.querySelector(":scope > .dw-sort")) continue;
      const button = table.ownerDocument.createElement("button");
      button.type = "button";
      button.className = "dw-sort";
      button.setAttribute("aria-label", `Sort by ${cellText(th) || `column ${i + 1}`}`);
      th.append(button);
    }
  }
}

/** A header's button pressed: its column ascending, then descending, then the page's own order. */
export function sortBy(button: Element): void {
  const th = button.closest("th")!;
  const table = th.closest("table")!;
  const body = table.querySelector("tbody")!;
  const column = headersOf(table).indexOf(th);
  const was = sorted.get(body);
  const order = was?.column !== column ? "ascending" : was.order === "ascending" ? "descending" : null;
  const nodes = was?.nodes ?? [...body.childNodes];
  for (const other of headersOf(table)) other.removeAttribute("aria-sort");
  if (order) {
    th.setAttribute("aria-sort", order);
    sorted.set(body, { column, order, nodes });
  } else sorted.delete(body);
  put(body, order ? inOrder(rowsOf(nodes), column, order) : nodes);
}

const rowsOf = (nodes: readonly ChildNode[]) => nodes.filter((n): n is Element & ChildNode => n.nodeType === 1);

/** While `root` is printed its tables are in the page's order, and after, as they were sorted. Returns what ends this. */
export function printInPageOrder(root: ParentNode): () => void {
  const bodies = () => [...root.querySelectorAll("tbody")].flatMap((body) => (sorted.has(body) ? [{ body, s: sorted.get(body)! }] : []));
  const before = () => bodies().forEach(({ body, s }) => put(body, s.nodes));
  const after = () => bodies().forEach(({ body, s }) => put(body, inOrder(rowsOf(s.nodes), s.column, s.order)));
  addEventListener("beforeprint", before);
  addEventListener("afterprint", after);
  return () => {
    removeEventListener("beforeprint", before);
    removeEventListener("afterprint", after);
  };
}
