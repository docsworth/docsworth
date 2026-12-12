import type { Node } from "commonmark";
import { parseGfm } from "../../../src/core/gfm.js";
import { regroupAdmonitions } from "./admonitions.js";
import { assignHeadingIds } from "./headings.js";

// Where each section starts in a page's source, for the editor: "edit this section" opens at a
// heading's line, and scroll sync pairs each heading's line with its place in the preview. The
// ids are the page view's (the same parse, boxes and Docusaurus ids as markdown.ts): the page view
// counts its dropped title line's heading first, and here that line is simply the first heading.
// Only the edit chunk imports this.

/** An h2–h6 heading: its id (as the page view gives it, without `dw-h-`) and its 1-based line. */
export interface Section {
  id: string;
  line: number;
}

/** Each h2–h6 that gets an id, in the order of the page. */
export function sectionLines(markdown: string): Section[] {
  const doc = parseGfm(markdown);
  // As markdown.ts does. Boxes move blocks without changing a heading, so no input found gives
  // other ids without this; it's here so this stays the renderer's own pipeline.
  regroupAdmonitions(doc, markdown);
  const out: Section[] = [];
  for (const [node, id] of assignHeadingIds(doc)) {
    const line = (node as Node).sourcepos?.[0]?.[0];
    if (typeof line === "number") out.push({ id, line });
  }
  return out;
}
