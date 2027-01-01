import { fromRoot } from "../../../src/core/from-root.js";
import { NEW_PAGE_DIR } from "../../../src/core/templates.js";

// Links to pages, as the editor's `[[` writes them: a relative Markdown link from the edited page
// to the other page's file, which every link resolver here reads back to that file (the preview's
// routeFor, core's resolveLink, lint through pageLinks), with the title as its text, escaped so it
// reads as written. Only the edit chunk imports this.

/** A page the editor may link to (ui_link_targets). */
export interface LinkTarget {
  id: string;
  title: string;
  path: string;
}

/** A segment as a destination holds it: what decodeURI reads back, with nothing CommonMark reads otherwise. */
function segment(s: string): string {
  return (
    encodeURI(s)
      // Parentheses can unbalance the destination; decodeURI reads them back.
      .replace(/[()]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)
      // `&` starts an entity reference CommonMark would decode, and decodeURI doesn't decode %26.
      .replace(/&/g, "\\&")
  );
}

/**
 * The destination from page `from` to page `to` (repo paths), always starting `./` or `../` so a
 * first segment can't read as a URL's scheme; null for a path with `?` or `#`, which every
 * resolver here cuts at before decoding, so no relative link can name it.
 */
export function relativeLink(from: string, to: string): string | null {
  if (/[?#]/.test(to)) return null;
  const dir = from.split("/").slice(0, -1);
  const target = to.split("/");
  let common = 0;
  while (common < dir.length && common < target.length - 1 && dir[common] === target[common]) common++;
  const up = dir.length - common;
  const rest = target.slice(common).map(segment).join("/");
  return up === 0 ? `./${rest}` : `${"../".repeat(up)}${rest}`;
}

/**
 * A Markdown link with `title` as its text: whitespace runs (a newline among them) become one
 * space, everything inline Markdown would read is escaped, and an empty title falls back to
 * `fallback`.
 */
export function linkMarkdown(title: string, destination: string, fallback: string): string {
  const text = title.replace(/\s+/g, " ").trim() || fallback;
  return `[${text.replace(/[\\`*_[\]<>&|~!]/g, "\\$&")}](${destination})`;
}

/**
 * A service's own folder before draft_page names it (at random): a segment no path can have (it
 * holds a NUL), so no page's folder is ever taken for it, and a link to a page there climbs out.
 */
const UNNAMED = "\u0000new";

/**
 * Where a new page (Capture) will be, as far as links from it go: `<root>/<dir>/<file>.md`, or
 * one directory deeper for a service in the default directory (`services/<slug>/index.md`). The
 * file's own name doesn't matter to a relative link.
 */
export function newPagePath(root: string, type: keyof typeof NEW_PAGE_DIR, dir: string | undefined): string {
  const given = (dir ?? "").trim().replace(/\/+$/g, "");
  if (type === "service" && !given) return `${root}/${NEW_PAGE_DIR[type]}/${UNNAMED}/index.md`;
  const under = given ? fromRoot(root, given) : NEW_PAGE_DIR[type];
  return `${root}/${under && `${under}/`}new-page.md`;
}
