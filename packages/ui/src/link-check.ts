import type { Node } from "commonmark";
import { parseGfm } from "../../../src/core/gfm.js";
import { assignHeadingIds, commentIn, fragmentOf } from "./headings.js";
import { resolveRelative } from "./markdown.js";
import { RESTRICTED_PLACEHOLDER } from "./page-copy.js";

// Where the links of a text being written lead, for the line by the editor that says which lead nowhere
// (components/link-check.tsx). Read off the tree the page view draws, so a link in code is none. It says
// only where each goes: whether there's a page the writer can see there is the server's to say
// (`ui_link_check`), which answers a hidden page as it does one that isn't there. Only the edit chunk imports this.

/** A link as written: its words, and its destination. */
export interface WrittenLink {
  text: string;
  dest: string;
}

export interface LinksTo {
  /** Each to a path under the knowledge root that only a page could be at. */
  pages: (WrittenLink & { path: string })[];
  /** Each to a heading of this text's own that it hasn't got. */
  headings: WrittenLink[];
  /** How many places read `[restricted page]`: links as this person was shown them. */
  restricted: number;
}

const ELSEWHERE = /^(?:[a-z][a-z0-9+.-]*:|\/\/)/i;

function textOf(node: Node): string {
  let out = "";
  const walker = node.walker();
  for (let e = walker.next(); e; e = walker.next()) if (e.entering && (e.node.type === "text" || e.node.type === "code")) out += e.node.literal ?? "";
  return out.replace(/\s+/g, " ").trim();
}

/**
 * The repo path a relative destination leads to, if only a page could be there: under `root`, and not
 * a file with an extension other than `.md`, which is an attachment. Null for any other: a path outside the
 * root may be a file of the repository's, and a route on a docs site is that site's to follow.
 */
function pathOf(dest: string, from: string, root: string): string | null {
  const written = dest.split(/[?#]/)[0]!;
  let decoded = written;
  try {
    decoded = decodeURI(written);
  } catch {
    /* read as written, as every resolver here reads it */
  }
  if (!decoded) return null;
  const path = resolveRelative(decoded.startsWith("/") ? "" : from, decoded);
  if (!path || (root && !path.startsWith(`${root}/`))) return null;
  return /\.[^./]+$/.test(path) && !/\.md$/i.test(path) ? null : path;
}

/**
 * What a link can go to in `html`: any element's id, and an `<a>`'s name. Read by the browser's own parser. A document
 * it makes this way has no window, so by the HTML standard it isn't fully active: nothing in it runs, and no image or
 * frame of it is fetched (layout.e2e.test.ts watches Chrome's requests for one). It's never attached or shown.
 */
function anchorsIn(html: string): string[] {
  if (!html) return [];
  const doc = new DOMParser().parseFromString(html, "text/html");
  return [...[...doc.querySelectorAll("[id]")].map((el) => el.id), ...[...doc.querySelectorAll("a[name]")].map((a) => a.getAttribute("name")!)];
}

/** The links of `markdown`, the text of the page at `from`, each destination once. */
export function linksTo(markdown: string, from: string, root: string): LinksTo {
  const doc = parseGfm(markdown);
  const pages = new Map<string, LinksTo["pages"][number]>();
  const own = new Map<string, WrittenLink>();
  let html = "";
  const walker = doc.walker();
  for (let e = walker.next(); e; e = walker.next()) {
    if (e.entering && (e.node.type === "html_inline" || e.node.type === "html_block")) html += e.node.literal ?? "";
    if (!e.entering || (e.node.type !== "link" && e.node.type !== "image")) continue;
    const dest = (e.node.destination ?? "").trim();
    if (!dest || ELSEWHERE.test(dest)) continue;
    const link = { text: textOf(e.node), dest };
    if (dest.startsWith("#")) {
      if (!own.has(dest)) own.set(dest, link);
      continue;
    }
    const path = pages.has(dest) ? null : pathOf(dest, from, root);
    if (path !== null) pages.set(dest, { ...link, path });
  }
  const has = (fragment: string, ids: ReadonlySet<string>) => {
    const id = fragmentOf(fragment);
    return fragment === "" || fragment.toLowerCase() === "top" || (id !== null && (ids.has(id) || commentIn(id) !== null));
  };
  let headings: WrittenLink[] = [];
  if (own.size) {
    // An anchor written as HTML too: the page view draws none, but GitHub and a docs site do.
    const ids = new Set([...assignHeadingIds(doc).values(), ...anchorsIn(html)]);
    headings = [...own.values()].filter((l) => !has(l.dest.slice(1), ids));
  }
  return { pages: [...pages.values()], headings, restricted: markdown.split(RESTRICTED_PLACEHOLDER).length - 1 };
}
