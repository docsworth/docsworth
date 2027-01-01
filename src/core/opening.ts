import { parseGfm } from "./gfm.js";
import { headingText } from "./search.js";

// Whether a page starts with its details. One that opens with a table, a list or code leaves its reader to work out
// whether it's the page they need.

/** The line Docsworth puts at the top of a page it copied: where it came from, not what it's for. */
const COPIED = /^(?:Captured|Promoted) from\b/;
/** A runbook's first section, which says it as a list. */
const WHEN = /^when to use\b/i;

/** Is there no description, and something other than a sentence, or when to use it, first under its headings? Not of a page with nothing in it. */
export function startsWithDetails({ description, body }: { description?: string | undefined; body: string }): boolean {
  if (description?.trim()) return false;
  for (let n = parseGfm(body).firstChild; n; n = n.next) {
    if (n.type === "heading") {
      if (WHEN.test(headingText(n).trim())) return false;
    } else if (n.type === "block_quote") {
      if (!COPIED.test(headingText(n).trim())) return false;
    } else if (n.type === "html_block") {
      // Any but a comment may hold the sentence, or a picture.
      if (!/^\s*<!--/.test(n.literal ?? "")) return false;
    } else if (n.type !== "thematic_break") return n.type !== "paragraph";
  }
  return false;
}
