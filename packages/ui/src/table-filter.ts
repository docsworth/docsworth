import { cellText } from "./table-sort.js";

// A long table of the page, in the page view alone: a field over it that leaves out the rows with no cell showing
// what's typed, and a header that stays in view. A row left out is marked, and hidden on screen by CSS: it's neither moved nor
// taken away, so whatever reads the page (page-words.ts, print, a sort) has every row, as before. The field holds no
// text of the page's or the app's: its name is a label, and how many rows are left out is drawn from an attribute.

/** More rows than this and a table is long. */
export const LONG_TABLE = 10;
const OUT = "data-dw-out";

const rowsOf = (table: Element) => [...(table.querySelector("tbody")?.children ?? [])];

/** A field over each long table under `root`. */
export function addFilters(root: ParentNode): void {
  for (const box of root.querySelectorAll(".dw-table-scroll")) {
    const table = box.querySelector("table");
    if (!table || box.classList.contains("dw-long") || rowsOf(table).length <= LONG_TABLE) continue;
    box.classList.add("dw-long");
    const tools = root.ownerDocument!.createElement("div");
    tools.className = "dw-table-filter";
    const field = root.ownerDocument!.createElement("input");
    field.type = "search";
    field.autocomplete = "off";
    field.placeholder = "Filter rows";
    field.setAttribute("aria-label", "Filter the rows of this table");
    tools.append(field);
    box.before(tools);
  }
}

const folded = (s: string) => s.replace(/\s+/g, " ").trim().toLocaleLowerCase();

/** The table under `field`, filtered by what's in it: a row stays where a cell shows that, in any case. What it says of it: "" where every row is there. */
export function filterRows(field: HTMLInputElement): string {
  const tools = field.closest(".dw-table-filter")!;
  const table = tools.nextElementSibling!.querySelector("table")!;
  const what = folded(field.value);
  const rows = rowsOf(table);
  let out = 0;
  for (const row of rows) {
    const stays = !what || [...row.children].some((cell) => folded(cellText(cell)).includes(what));
    row.toggleAttribute(OUT, !stays);
    if (!stays) out++;
  }
  const said = !out ? "" : out === rows.length ? `No row has that: all ${rows.length} are left out` : `${rows.length - out} of ${rows.length} rows, ${out} left out`;
  if (said) tools.setAttribute("data-said", said);
  else tools.removeAttribute("data-said");
  return said;
}

const elementOf = (node: Node) => (node.nodeType === 1 ? (node as Element) : node.parentElement);
/** Whether `node` is in a row left out. */
export const isLeftOut = (node: Node) => Boolean(elementOf(node)?.closest(`tr[${OUT}]`));

/** Shows the row `node` is in, where it's left out: the filter goes, so what's typed and what's shown still agree. */
export function showRow(node: Node): void {
  const field = elementOf(node)?.closest(`tr[${OUT}]`)?.closest(".dw-table-scroll")?.previousElementSibling?.querySelector("input");
  if (!field) return;
  field.value = "";
  // As someone clearing it would, for whoever listens.
  field.dispatchEvent(new Event("input", { bubbles: true }));
}

/**
 * Keeps each long table's header in view: in the page where the table fits its column, by CSS alone. One wider scrolls
 * sideways in a box, and that box is what a sticky header sticks in, so it's marked `dw-wide`, and CSS gives it a
 * height to scroll in. Returns what ends the watching.
 */
export function watchWidths(root: ParentNode): () => void {
  const boxes = [...root.querySelectorAll<HTMLElement>(".dw-table-scroll.dw-long")];
  if (!boxes.length || typeof ResizeObserver === "undefined") return () => {};
  const measure = () => {
    // By the box's outer width: its own scrollbar, once it has a height, doesn't count, so it can't turn itself back.
    const wide = boxes.map((box) => box.querySelector("table")!.offsetWidth > box.offsetWidth);
    boxes.forEach((box, i) => box.classList.toggle("dw-wide", wide[i]));
  };
  const watch = new ResizeObserver(measure);
  for (const box of boxes) {
    watch.observe(box);
    watch.observe(box.querySelector("table")!);
  }
  return () => watch.disconnect();
}
