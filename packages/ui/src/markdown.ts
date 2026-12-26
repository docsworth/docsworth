import { HtmlRenderer, Node } from "commonmark";
import { parseGfm } from "../../../src/core/gfm.js";
import { isBreakTag } from "../../../src/core/gfm-blocks.js";
import { regroupAdmonitions } from "./admonitions.js";
import { appPath } from "./base.js";
import { assignHeadingIds, fragmentOf, hashFor, isHeadingId } from "./headings.js";

// Page markdown is untrusted text written by people. It renders through commonmark.js in
// safe mode (raw HTML dropped), after the tree is rewritten so that what reaches the page
// can only be text, in-app links and plain external links:
//   - an image becomes a link to it: nothing on a page is fetched by the viewer's browser. Where
//     the host draws attachments (`attachments`), an image naming one of the page's own (a
//     relative PNG, JPEG, GIF or WebP) is an `<img>` with no `src`, and a link to one (or a PDF)
//     a link to `#`; each carries `data-dw-att` = the index of its destination, which the host
//     fetches through `ui_attachment` and fills in. Page text never reaches a `src` or `href`.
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
  /**
   * Draw the page's attachments, the files under `knowledgeRoot` it links to: their destinations
   * are pushed to `found`, each element marked with its index in `data-dw-att`, for the host to
   * fetch and fill. Without it, every image is a link and every attachment link text, as before.
   */
  attachments?: { knowledgeRoot: string; found: string[] };
}

const IMAGE_EXT = /\.(?:png|jpe?g|gif|webp)$/i;
const ATTACHMENT_EXT = /\.(?:png|jpe?g|gif|webp|pdf)$/i;

/** The repo path a relative destination names, if it's an attachment of the kind `ext` takes. */
function attachmentPath(destination: string, opts: RenderOptions, ext: RegExp): string | null {
  if (!destination || SCHEME.test(destination) || destination.startsWith("//") || destination.startsWith("#")) return null;
  let decoded: string;
  try {
    decoded = decodeURI(destination.split(/[?#]/)[0]!);
  } catch {
    return null;
  }
  const path = decoded ? resolveRelative(opts.pagePath, decoded) : null;
  // Under the knowledge root only, where ui_attachment serves from: anything else stays a link.
  const root = opts.attachments?.knowledgeRoot.replace(/\/+$/, "");
  return path && root && path.startsWith(`${root}/`) && ext.test(path) ? path : null;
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

/** Where an app route for page `id` goes, under the app's base. */
export const pageRoute = (id: string) => appPath(`/p/${encodeURIComponent(id)}`);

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
  // Attachments the host draws: images kept as images, marked; links to them kept, marked. The
  // destination goes to the host's list, never into the element.
  const drawn = new Map<Node, number>();
  const marked = (node: Node) => {
    const n = opts.attachments!.found.push(node.destination ?? "") - 1;
    node.destination = "";
    return n;
  };
  // Images first: each becomes a link (to the same destination) labelled with its alt text,
  // or, inside a link, that label as text, since a link can't hold another link.
  for (const img of images) {
    if (opts.attachments && !insideLink(img) && attachmentPath(img.destination ?? "", opts, IMAGE_EXT)) {
      drawn.set(img, marked(img));
      continue;
    }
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
  const downloads = new Map<Node, number>();
  for (const link of links) {
    const dest = (link.destination ?? "").trim();
    if (EXTERNAL.test(dest)) continue;
    const route = SCHEME.test(dest) || dest.startsWith("//") ? null : routeFor(dest, opts);
    if (route) link.destination = route;
    else if (opts.attachments && attachmentPath(link.destination ?? "", opts, ATTACHMENT_EXT)) {
      downloads.set(link, marked(link));
      link.destination = "#";
    } else unwrap(link);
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
    const n = downloads.get(node);
    if (n !== undefined) out.push(["class", "dw-attachment-link"], ["data-dw-att", String(n)]);
    return out;
  };
  // A drawn image: fixed attributes and its index, no `src` (so nothing is fetched until the
  // host sets one), its alt text as commonmark.js writes it, escaped.
  const image = (renderer as unknown as Record<string, (node: Node, entering: boolean) => void>).image!;
  (renderer as unknown as Record<string, unknown>).image = function (this: Renderer & { disableTags: number; lit(s: string): void }, node: Node, entering: boolean) {
    const n = drawn.get(node);
    if (n === undefined) return image.call(this, node, entering);
    if (entering) {
      if (this.disableTags === 0) this.lit(`<img class="dw-attachment" data-dw-att="${n}" alt="`);
      this.disableTags += 1;
    } else {
      this.disableTags -= 1;
      if (this.disableTags === 0) this.lit(`"${node.title ? ` title="${this.esc(node.title)}"` : ""} />`);
    }
  };
  // A cell can hold a line break no other way. The tag is ours, never the page's own.
  const raw = (renderer as unknown as Record<string, (node: Node) => void>).html_inline!;
  (renderer as unknown as Record<string, unknown>).html_inline = function (this: Renderer & { tag(name: string, attrs: [], closed: boolean): void }, node: Node) {
    if (isBreakTag(node)) this.tag("br", [], true);
    else raw.call(this, node);
  };
  const html = renderer.render(doc);
  // External links open in a new tab and say nothing about where the reader came from.
  return html.replace(/<a href="((?:https?:|mailto:)[^"]*)"/gi, '<a href="$1" target="_blank" rel="noopener noreferrer"');
}
