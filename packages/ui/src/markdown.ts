import { HtmlRenderer, Node } from "commonmark";
import { parseGfm } from "../../../src/core/gfm.js";
import { regroupAdmonitions } from "./admonitions.js";
import { assignHeadingIds, fragmentOf, hashFor, isHeadingId } from "./headings.js";

// Page markdown is untrusted text written by people. It renders through commonmark.js in
// safe mode (raw HTML dropped), after the tree is rewritten so that what reaches the page
// can only be text, in-app links and plain external links:
//   - an image becomes a link to it: nothing on a page is fetched by the viewer's browser
//   - a relative link that resolves to a page the viewer can see becomes an app route;
//     any other relative link becomes its text
//   - only http, https and mailto links stay links; every other scheme becomes its text
// The server has already replaced links to pages the viewer can't see with
// `[restricted page]`, which renders as that text.
// Tables render as GFM tables, which commonmark.js doesn't: see src/core/gfm.ts, the parse
// this renders from (search's text snippets read it too). Docusaurus's admonitions render as
// boxes, built by moving blocks already parsed (./admonitions.ts), before any of the above.
// Headings get Docusaurus's ids (./headings.ts), so `page.md#section` lands on the section. Page
// text reaches an `id` only in a heading's slug alphabet, checked again here as it's written, and
// prefixed `dw-h-`, so no id can name a script's global or the app's own elements.

export interface RenderOptions {
  /** The page's repo path, e.g. knowledge/runbooks/deploy-production.md. */
  pagePath: string;
  /** Visible pages by repo path, to turn relative links into app routes. */
  pageIds: ReadonlyMap<string, string>;
  /** Text the view dropped before `markdown` (the page view's title line): its headings count first. */
  before?: string;
  /** A `#` link beside each h2–h6 with an id, to copy a section's link: the web app's page view only. */
  hashLinks?: boolean;
}

const EXTERNAL = /^(?:https?:|mailto:)/i;
const SCHEME = /^[a-z][a-z0-9+.-]*:/i;

/** `target` resolved against `from`'s directory, as a repo path; null when it leaves the repo. */
export function resolveRelative(from: string, target: string): string | null {
  const parts = from.split("/").slice(0, -1);
  for (const seg of target.split("/")) {
    if (seg === "" || seg === ".") continue;
    if (seg === "..") {
      if (parts.length === 0) return null;
      parts.pop();
    } else parts.push(seg);
  }
  return parts.join("/");
}

/** Where an app route for page `id` goes. */
export const pageRoute = (id: string) => `/p/${encodeURIComponent(id)}`;

function textOf(node: Node): string {
  let out = "";
  const walker = node.walker();
  for (let e = walker.next(); e; e = walker.next()) if (e.entering && e.node.literal && (e.node.type === "text" || e.node.type === "code")) out += e.node.literal;
  return out;
}

/** Whether `node` sits inside a link (parseGfm nests links and images at most 32 deep). */
function insideLink(node: Node): boolean {
  for (let p = node.parent; p; p = p.parent) if (p.type === "link") return true;
  return false;
}

/** Replace `node` with its children, so a link becomes its text. */
function unwrap(node: Node): void {
  while (node.firstChild) node.insertBefore(node.firstChild);
  node.unlink();
}

/** The app route for a relative link, or null if it names no page the viewer can see. */
function routeFor(destination: string, opts: RenderOptions): string | null {
  const hash = destination.indexOf("#");
  const pathPart = hash < 0 ? destination : destination.slice(0, hash);
  if (!pathPart) {
    // A link within the page: `#` alone is its top; any other fragment stays a link only if a
    // heading could have it (so never the web app's `#t=` token fragment, which reloads the tab).
    if (hash < 0) return null;
    const fragment = destination.slice(hash + 1);
    if (fragment === "") return "#";
    const id = fragmentOf(fragment);
    return id === null ? null : hashFor(id);
  }
  let decoded: string;
  try {
    decoded = decodeURI(pathPart);
  } catch {
    return null;
  }
  const path = resolveRelative(opts.pagePath, decoded);
  const id = path ? opts.pageIds.get(path) : undefined;
  if (!id) return null;
  // A section of that page: its fragment, if a heading could have it.
  const fragment = hash < 0 ? null : fragmentOf(destination.slice(hash + 1));
  return pageRoute(id) + ((fragment !== null && hashFor(fragment)) || "");
}

export function renderMarkdown(markdown: string, opts: RenderOptions): string {
  const doc = parseGfm(markdown);
  regroupAdmonitions(doc, markdown);
  // Before the rewriting below, which turns an image into a link labelled `image: …`.
  const ids = assignHeadingIds(doc, { before: opts.before ? parseGfm(opts.before) : undefined });
  return renderDocument(doc, opts, ids);
}

const NO_IDS: ReadonlyMap<Node, string> = new Map();
const HASH_LINK: readonly (readonly [string, string])[] = [
  ["class", "dw-hash-link"],
  ["aria-label", "Link to this section"],
  ["title", "Link to this section"],
];
type Attrs = [string, string][];
/** What commonmark.js's renderer has, though its types don't say so. */
type Renderer = HtmlRenderer & { attrs(node: Node): Attrs; esc(s: string): string };

/**
 * A parsed page as safe HTML: the rewriting above, then commonmark.js in safe mode. Changes `doc`.
 * `ids` are the headings' ids (`assignHeadingIds`); without them, headings have none.
 */
export function renderDocument(doc: Node, opts: RenderOptions, ids: ReadonlyMap<Node, string> = NO_IDS): string {
  const links: Node[] = [];
  const images: Node[] = [];
  const walker = doc.walker();
  for (let e = walker.next(); e; e = walker.next()) {
    if (!e.entering) continue;
    if (e.node.type === "link") links.push(e.node);
    else if (e.node.type === "image") images.push(e.node);
  }
  // Images first: each becomes a link (to the same destination) labelled with its alt text,
  // or, inside a link, that label as text, since a link can't hold another link.
  for (const img of images) {
    const label = new Node("text");
    label.literal = `image: ${textOf(img) || img.destination || ""}`;
    if (insideLink(img)) {
      img.insertBefore(label);
    } else {
      const link = new Node("link");
      link.destination = img.destination ?? "";
      link.appendChild(label);
      img.insertBefore(link);
      links.push(link);
    }
    img.unlink();
  }
  for (const link of links) {
    const dest = (link.destination ?? "").trim();
    if (EXTERNAL.test(dest)) continue;
    const route = SCHEME.test(dest) || dest.startsWith("//") ? null : routeFor(dest, opts);
    if (route) link.destination = route;
    else unwrap(link);
  }
  // After the rewriting, which they needn't go through: a link to each heading's own id.
  const hashLinks = new Set<Node>();
  if (opts.hashLinks)
    for (const [heading, id] of ids) {
      const href = heading.level >= 2 ? hashFor(id) : null;
      if (href === null) continue;
      const link = new Node("link");
      link.destination = href;
      heading.appendChild(link);
      hashLinks.add(link);
    }
  const renderer = new HtmlRenderer({ safe: true }) as Renderer;
  const attrs = renderer.attrs;
  // A fresh array each call: commonmark.js pushes a link's href onto it.
  renderer.attrs = function (node) {
    const out = attrs.call(this, node);
    const id = node.type === "heading" ? ids.get(node) : undefined;
    if (id !== undefined && isHeadingId(id)) out.push(["id", this.esc(`dw-h-${id}`)]);
    if (hashLinks.has(node)) for (const [name, value] of HASH_LINK) out.push([name, value]);
    return out;
  };
  const html = renderer.render(doc);
  // External links open in a new tab and say nothing about where the reader came from.
  return html.replace(/<a href="((?:https?:|mailto:)[^"]*)"/gi, '<a href="$1" target="_blank" rel="noopener noreferrer"');
}
