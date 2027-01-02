import { type Place, type Searched, searched } from "../../../src/core/comment-words.js";
import { isLeftOut } from "./table-filter.js";
import { inPageOrder, sortedRow } from "./table-sort.js";

// The text of a page as it's drawn, for the words a comment is on: a selection to where it is in that
// text, and a place in it back to a range of the page. The server reads the same text from the page's
// markdown (`plainText`, src/core/search.ts), so what's chosen here is found there. What the app itself
// adds to a page is left out, and an image reads as the server labels it. A table its reader has sorted
// is read in the page's order: the same text, whose words then stand elsewhere in the document. One they've
// filtered is read whole: the rows left out are in the text, and in no selection.

/** A part of the text: from one text node, or an image's label. */
interface Part {
  start: number;
  end: number;
  node: Text | Element;
}
export interface DrawnText {
  page: Searched;
  parts: Part[];
}

/** Elements that part no words: `a<b>b</b>` is one. Any other stands apart from what's next to it, as a block does. */
const INLINE = new Set(["a", "code", "del", "em", "span", "strong"]);
/** An address an image has instead of words, which the page doesn't hold: a character no page's text can be found by. */
export const UNSAID = "\uFFFC";

export function drawnText(root: Element): DrawnText {
  const parts: Part[] = [];
  let text = "";
  const add = (node: Part["node"], words: string) => {
    if (words) parts.push({ start: text.length, end: text.length + words.length, node });
    text += words;
  };
  const read = (el: Element) => {
    for (const n of inPageOrder(el)) {
      if (n.nodeType === 3) add(n as Text, (n as Text).data);
      if (n.nodeType !== 1) continue;
      const child = n as Element;
      const name = child.localName;
      if (name === "img") {
        // A diagram's says it's one: its source, after it, is what the page holds.
        if (child.classList.contains("dw-attachment")) add(child, `image: ${child.getAttribute("alt") || UNSAID}`);
      } else if (INLINE.has(name)) read(child);
      else if (!(name === "summary" && child.closest(".dw-diagram"))) {
        read(child);
        text += " ";
      }
    }
  };
  read(root);
  return { page: searched(text), parts };
}

/** What `range` holds of each part that's on screen, in the text's order. */
function held(drawn: DrawnText, range: Range): Place[] {
  const places: Place[] = [];
  for (const { node, ...part } of drawn.parts) {
    if (!range.intersectsNode(node) || isLeftOut(node)) continue;
    const text = node.nodeType === 3;
    const start = part.start + (text && node === range.startContainer ? range.startOffset : 0);
    const end = text && node === range.endContainer ? part.start + range.endOffset : part.end;
    if (start < end) places.push({ start, end });
  }
  return places;
}

/** Whether what `range` holds is more than one run of the text: rows only a sorted table, or a filtered one, puts together. */
export function isApart(drawn: DrawnText, range: Range): boolean {
  return held(drawn, range).some((p, i, all) => i > 0 && drawn.page.text.slice(all[i - 1]!.end, p.start).trim() !== "");
}

/** Whether `range` runs over rows a filter leaves out, which its reader doesn't see chosen. */
export const skipsRows = (drawn: DrawnText, range: Range) => drawn.parts.some(({ node }) => isLeftOut(node) && range.intersectsNode(node));

/** `place` less the spaces at its ends; null where it holds nothing else. */
export function trimmed(drawn: DrawnText, { start, end }: Place): Place | null {
  const words = drawn.page.text.slice(start, end);
  const lead = words.length - words.trimStart().length;
  return lead === words.length ? null : { start: start + lead, end: end - (words.length - words.trimEnd().length) };
}

/** Where `range` is in the text, less the spaces at its ends; null where it holds none of it, or no one run. */
export function placeOf(drawn: DrawnText, range: Range): Place | null {
  const places = held(drawn, range);
  if (!places.length || isApart(drawn, range)) return null;
  return trimmed(drawn, { start: places[0]!.start, end: places.at(-1)!.end });
}

/** The part of the page at `place`: a range, or one for each row of a sorted table it's in. None where it's not in the page now. */
export function rangesOf(drawn: DrawnText, place: Place): Range[] {
  const runs: (Place & { row: Element | null })[] = [];
  for (const p of drawn.parts) {
    // The space between a table's rows is in none of them, and a sort leaves it anywhere.
    if (p.end <= place.start || p.start >= place.end || !drawn.page.text.slice(p.start, p.end).trim()) continue;
    const row = sortedRow(p.node);
    const run = runs.at(-1);
    if (run?.row === row) run.end = Math.min(p.end, place.end);
    else runs.push({ start: Math.max(p.start, place.start), end: Math.min(p.end, place.end), row });
  }
  const ranges = runs.map((run) => rangeOf(drawn, run));
  return ranges.every((r) => r !== null) ? ranges : [];
}

/** The same as one range, for a `place` in no sorted table, or in one row of it. */
export function rangeOf(drawn: DrawnText, place: Place): Range | null {
  const first = drawn.parts.find((p) => p.end > place.start);
  const last = drawn.parts.findLast((p) => p.start < place.end);
  if (!first || !last || !first.node.isConnected || !last.node.isConnected) return null;
  const range = first.node.ownerDocument.createRange();
  try {
    if (first.node.nodeType === 3) range.setStart(first.node, Math.max(0, place.start - first.start));
    else range.setStartBefore(first.node);
    if (last.node.nodeType === 3) range.setEnd(last.node, Math.min(last.end, place.end) - last.start);
    else range.setEndAfter(last.node);
  } catch {
    return null; // its text has changed since it was read
  }
  return range;
}
