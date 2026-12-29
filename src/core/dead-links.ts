// The links of a page that lead to no page its reader can see. Redaction leaves `[restricted page]` for a
// link to a page they can't see, and the same for one to a page that isn't there, so this reads only that,
// in the text the reader is shown: it can't tell the two apart, and says nothing the page doesn't.

import { RESTRICTED } from "./acl.js";
import { pageSections } from "./search.js";

/** How much of the page is given either side of one, in UTF-16 units: enough to know it by. */
export const AROUND_LINK = 70;

export interface DeadLink {
  /** The words around it, as a reader sees them, the placeholder among them. */
  text: string;
  /** The heading it's under, by place in `headings`; -1 before the first. */
  heading: number;
}

interface PageDeadLinks {
  /** Every heading's text, in the page's order (`headingText`), and its level. */
  headings: string[];
  levels: number[];
  links: DeadLink[];
}

/** The words of `text` around `start` to `end`, whole ones, none from before `from` or after `to`: an ellipsis where there's more. */
function around(text: string, start: number, end: number, from: number, to: number): string {
  if (start - from > AROUND_LINK) {
    from = start - AROUND_LINK;
    const space = text.indexOf(" ", from);
    if (space < start) from = space + 1;
    else if (/[\udc00-\udfff]/.test(text[from]!)) from++;
  }
  if (to - end > AROUND_LINK) {
    to = end + AROUND_LINK;
    const space = text.lastIndexOf(" ", to);
    if (space >= end) to = space;
    else if (/[\udc00-\udfff]/.test(text[to]!)) to--;
  }
  return `${from > 0 ? "\u2026" : ""}${text.slice(from, to).trim()}${to < text.length ? "\u2026" : ""}`;
}

/**
 * Where `content`, a page's text as its reader is shown it, reads `[restricted page]`, in its order: as the
 * page view draws it (search.ts, `pageSections`), so one it doesn't show (in a comment, say) isn't there.
 */
export function deadLinks(content: string, title: string): PageDeadLinks {
  const { headings, levels, sections } = pageSections(content, title);
  const links: DeadLink[] = [];
  for (const { text, heading } of sections)
    // Each with the words up to the one before it and the one after, so two in one line read apart.
    for (let before = 0, at = text.indexOf(RESTRICTED), next; at >= 0; at = next) {
      const end = at + RESTRICTED.length;
      next = text.indexOf(RESTRICTED, end);
      links.push({ text: around(text, at, end, before, next < 0 ? text.length : next), heading });
      before = end;
    }
  return { headings, levels, links };
}
