// GitHub's task lists, alerts and collapsible sections, read off the finished tree `parseGfm` (./gfm.ts) makes. They're
// there and not in the web app because search's text snippets read the same tree, so a snippet
// holds the words the page shows. Each becomes nodes whose only HTML is the fixed tags below; the
// page's own text stays in text nodes. What makes one, GitHub's own renderer said (`gh api
// markdown`).

import { Node } from "commonmark";
import { Parser } from "./commonmark.js";

/** A node that renders as the given fixed tags around its children. Blocks get their own line. */
export function custom(type: "custom_block" | "custom_inline", onEnter: string, onExit: string): Node {
  const n = new Node(type);
  n.onEnter = onEnter;
  n.onExit = onExit;
  return n;
}

/** Puts `node` on the lines `from` is on: the web app proves its own boxes by the lines blocks are on. */
function onLinesOf(from: Node, node: Node): void {
  (node as unknown as { _sourcepos: unknown })._sourcepos = from.sourcepos;
}

/** The text a node's first children, all text nodes, start with: `length` characters, or fewer. */
function startOf(parent: Node, length: number): string {
  let text = "";
  for (let n = parent.firstChild; n?.type === "text" && text.length < length; n = n.next) text += n.literal ?? "";
  return text.slice(0, length);
}

/** Takes the first `length` characters off a node whose first children are text (`startOf`). */
function cutStart(parent: Node, length: number): void {
  while (length > 0) {
    const n = parent.firstChild!;
    const text = n.literal ?? "";
    n.literal = text.slice(length);
    length -= text.length;
    if (!n.literal) n.unlink();
  }
}

const TODO = '<input class="dw-task" type="checkbox" disabled aria-label="Incomplete task">';
const DONE = '<input class="dw-task" type="checkbox" disabled checked aria-label="Completed task">';

/**
 * A list item that starts `[ ] ` or `[x] ` gets a checkbox for it, read-only: ticking one would be
 * an edit. Read from the text as it shows, as GitHub does, so a defined `[x]` is a link and no task.
 */
export function markTasks(doc: Node): void {
  const walker = doc.walker();
  for (let e = walker.next(); e; e = walker.next()) {
    const first = e.entering && e.node.type === "item" ? e.node.firstChild : null;
    if (first?.type !== "paragraph") continue;
    const mark = /^\[([ xX])\][ \t]$/.exec(startOf(first, 4));
    if (!mark) continue;
    cutStart(first, 4);
    const box = custom("custom_inline", mark[1] === " " ? TODO : DONE, "");
    if (first.firstChild) first.firstChild.insertBefore(box);
    else first.appendChild(box);
  }
}

/** Whether `node` is the box `markTasks` gives an unticked task. */
export const isOpenTask = (node: Node): boolean => node.type === "custom_inline" && node.onEnter === TODO;

/** The boxes a page's callouts show as: GitHub's alerts here, Docusaurus's in the web app (its admonitions.ts). */
export type BoxStyle = "note" | "tip" | "info" | "warning" | "danger";
const BOX: Record<BoxStyle, string> = {
  note: '<div class="dw-admonition dw-admonition-note">',
  tip: '<div class="dw-admonition dw-admonition-tip">',
  info: '<div class="dw-admonition dw-admonition-info">',
  warning: '<div class="dw-admonition dw-admonition-warning">',
  danger: '<div class="dw-admonition dw-admonition-danger">',
};
const BOX_HEADING = '<div class="dw-admonition-heading"><span class="dw-admonition-icon" aria-hidden="true"></span>';
const BOX_CONTENT = '<div class="dw-admonition-content">';

/** A box of `style`, titled `title` (nodes, or text), its content still empty. */
export function box(style: BoxStyle, title: string | readonly Node[]): { node: Node; content: Node } {
  const node = custom("custom_block", BOX[style], "</div>");
  const heading = custom("custom_inline", BOX_HEADING, "</div>");
  if (typeof title === "string") {
    const text = new Node("text");
    text.literal = title;
    heading.appendChild(text);
  } else for (const n of title) heading.appendChild(n);
  const content = custom("custom_block", BOX_CONTENT, "</div>");
  node.appendChild(heading);
  node.appendChild(content);
  return { node, content };
}

/** GitHub's five alerts: what each is titled, and the box nearest to GitHub's colour for it. */
const ALERTS: ReadonlyMap<string, [title: string, style: BoxStyle]> = new Map([
  ["note", ["Note", "note"]],
  ["tip", ["Tip", "tip"]],
  ["important", ["Important", "info"]],
  ["warning", ["Warning", "warning"]],
  ["caution", ["Caution", "danger"]],
]);
/** A tag that is a line break and nothing else. The page view draws one of its own in its place (packages/ui/src/markdown.ts). */
export const isBreakTag = (n: Node): boolean => n.type === "html_inline" && /^<br\s*\/?>$/i.test(n.literal ?? "");

const ALERT = /^\[!(note|tip|important|warning|caution)\][ \t]*$/i;

/**
 * A quote at the top level whose first line is `[!NOTE]` (or another alert's marker) and nothing
 * else, with more after it, is a box. Not one in a list, a quote or a section (so after
 * `foldSections`): GitHub leaves those quotes.
 */
export function boxAlerts(doc: Node): void {
  const folds: Node[] = [];
  for (let quote = doc.firstChild, next: Node | null; quote; quote = next) {
    next = quote.next;
    trackFolds(quote, folds);
    const first = quote.type === "block_quote" && folds.length === 0 ? quote.firstChild : null;
    if (first?.type !== "paragraph") continue;
    const type = ALERT.exec(startOf(first, Infinity))?.[1];
    if (type === undefined) continue;
    // The marker's text nodes, then a line's end, or the paragraph's with another block after it.
    let end = first.firstChild;
    while (end?.type === "text") end = end.next;
    if (end ? end.type !== "softbreak" && end.type !== "linebreak" : !first.next) continue;
    while (first.firstChild !== end) first.firstChild!.unlink();
    end?.unlink();
    if (!first.firstChild) first.unlink();
    const [title, style] = ALERTS.get(type.toLowerCase())!;
    const { node, content } = box(style, title);
    onLinesOf(quote, node);
    while (quote.firstChild) content.appendChild(quote.firstChild);
    quote.insertBefore(node);
    quote.unlink();
  }
}

const FOLD = '<details class="dw-fold">';
const FOLD_OPEN = '<details class="dw-fold" open>';
const FOLD_END = "</details>";
const MAX_FOLDS = 16;
/** The two tags, wherever raw HTML holds one. */
const FOLD_TAG = /<\/?(?:details|summary)(?=[\s/>]|$)/i;
/**
 * The next piece of raw HTML that's one of ours: the two tags, bare (but `open`); a bare mark or
 * break, which shows nothing here; text.
 */
const PIECE = /<(\/?)(details|summary)\s*>|<details\s+(open)\s*>|<\/?(?:b|strong|i|em|code)\s*>|(<\/?h[1-6]\s*>|<br\s*\/?>)|([^<]+)/iy;
/**
 * The next piece of any raw HTML that CommonMark's grammar and a browser read alike: a tag, its
 * quoted values and all; a comment; text.
 */
const ANY_PIECE =
  /<(\/?)([a-z][a-z0-9-]*)(?:(?:\s+[a-z_:][a-z0-9:._-]*(?:\s*=\s*(?:[^"'=<>`\s]+|'[^']*'|"[^"]*"))?)*\s*\/?>)|<!--(?!-?>)[^]*?--(!?)>|[^<]+/iy;

/** A section as its tags pair: whether it's proved, and its summary's text, once read. */
interface Fold {
  open: boolean;
  ok: boolean;
  /** Something shows in it already, or its summary has been read: no summary may follow. */
  begun: boolean;
  summary: string;
  /** It, and every section around it, holds a tag that wasn't read. */
  cut: boolean;
}
/** What a block of raw HTML holds: a section's start or end, or text in one (or in none). */
type Part = { fold: Fold; end: boolean } | { fold: Fold | undefined; text: string };

/**
 * GitHub's collapsible sections: `<details>` and `<summary>`, the only raw HTML that gets through,
 * and as fixed tags of our own, so no attribute is copied. The blocks of raw HTML that hold the
 * tags are read again; the Markdown between them stays where commonmark.js put it. They're
 * read container by container, and in each the tags pair as a browser pairs them. A section is
 * made where both its tags, and all of the blocks they stand in, are ones this reads; any other
 * shows as raw HTML always has (the tags gone, and the text in their blocks), and doesn't change
 * those around it, beside it or in it. A tag that isn't in a block of its own (one in a
 * paragraph, or an end too many in a list) could close the sections around it, so none holds one.
 */
export function foldSections(doc: Node): void {
  const holds = new Set<Node>(); // containers of a block with one of the tags
  const unread = new Set<Node>(); // nodes holding a tag that could close a section around them
  const walker = doc.walker();
  for (let e = walker.next(); e; e = walker.next()) {
    const { node } = e;
    if (!node.isContainer) {
      if (!foldHtml(node)) continue;
      if (node.type === "html_block") holds.add(node.parent!);
      else unread.add(node.parent!);
    } else if (!e.entering) {
      if (holds.has(node) && !foldIn(node, unread)) unread.add(node);
      if (unread.has(node) && node.parent) unread.add(node.parent);
    }
  }
}

/** Whether `n` is raw HTML with one of the two tags in it, but not a comment. */
function foldHtml(n: Node): boolean {
  return (n.type === "html_block" || n.type === "html_inline") && FOLD_TAG.test(n.literal ?? "") && !isComment(n.literal!.trim());
}
/** Whether `html` is one comment, which a browser ends where CommonMark does, and nothing else. */
const isComment = (html: string) => html.startsWith("<!--") && html.endsWith("-->") && html.search(/--!?>/) === html.length - 3;

/** Folds the sections among `parent`'s children; false where a tag in it could close one around it. */
function foldIn(parent: Node, unread: ReadonlySet<Node>): boolean {
  const folds: Fold[] = []; // those open, outermost first
  const read: [Node, Part[]][] = [];
  let inside = true;
  const start = (open: boolean, ok: boolean): Fold => {
    const top = folds.at(-1);
    if (top) top.begun = true;
    const fold: Fold = { open, ok: ok && folds.length < MAX_FOLDS, begun: false, summary: "", cut: false };
    folds.push(fold);
    return fold;
  };
  /** The section a `</details>` ends; with none open, a browser ignores it, unless one is around `parent`. */
  const end = (): Fold | undefined => {
    if (folds.length === 0) inside = false;
    return folds.pop();
  };
  for (let c = parent.firstChild; c; c = c.next) {
    if (!foldHtml(c)) {
      if (c.type === "html_block") continue; // a comment, or a tag that shows nothing
      const top = folds.at(-1);
      if (top) top.begun = true;
      if (unread.has(c)) for (let i = folds.length - 1; i >= 0 && !folds[i]!.cut; i--) folds[i]!.cut = true;
      continue;
    }
    const parts = partsOf(c.literal!, folds, start, end);
    if (parts) read.push([c, parts]);
    else if (!pairOnly(c.literal!, folds, start, end)) return false;
  }
  for (const fold of folds) fold.ok = false; // never closed
  const ok = (fold: Fold | undefined) => fold !== undefined && fold.ok && !fold.cut;
  for (const [html, parts] of read) {
    if (!parts.some((p) => ok(p.fold))) continue;
    const block = custom("custom_block", "", "");
    for (const p of parts) {
      if (p.fold && !ok(p.fold)) continue;
      if ("text" in p) block.appendChild(holding("<p>", "</p>", p.text));
      else if (p.end) block.appendChild(custom("custom_block", FOLD_END, ""));
      else {
        block.appendChild(custom("custom_block", p.fold.open ? FOLD_OPEN : FOLD, ""));
        // What a browser calls one with no summary, or a blank one that nobody could name.
        block.appendChild(holding("<summary>", "</summary>", p.fold.summary.trim() || "Details"));
      }
    }
    onLinesOf(html, block);
    html.insertBefore(block);
    html.unlink();
  }
  return inside;
}

/** What `html` holds, read strictly, its sections paired; null, with nothing paired, if it holds anything else. */
function partsOf(html: string, folds: Fold[], start: (open: boolean, ok: boolean) => Fold, end: () => Fold | undefined): Part[] | null {
  const pieces: RegExpExecArray[] = [];
  for (let at = 0; at < html.length; at = PIECE.lastIndex) {
    PIECE.lastIndex = at;
    const m = PIECE.exec(html);
    if (!m) return null;
    pieces.push(m);
  }
  const parts: Part[] = [];
  let text = "";
  let summary: Fold | null = null; // whose summary this is in
  // What was read since the last of the two tags.
  const flush = () => {
    const shown = decoded(text);
    text = "";
    if (!shown) return;
    const fold = folds.at(-1);
    if (fold) fold.begun = true;
    parts.push({ fold, text: shown });
  };
  for (const [, slash, tag, open, space, words] of pieces) {
    if (words !== undefined) text += words;
    else if (space !== undefined) text += " ";
    if (tag === undefined && open === undefined) continue;
    const top = folds.at(-1);
    if (tag?.toLowerCase() === "summary") {
      if (slash && summary) {
        summary.summary = decoded(text);
        text = "";
        summary = null;
        continue;
      }
      flush();
      if (!top) continue; // no section's, so its text is all that shows
      // A second (or one in the first), one after something that shows, or an end alone.
      if (slash || top.begun) top.ok = false;
      else summary = top;
      top.begun = true;
      continue;
    }
    if (summary) summary.ok = false; // a section's tag in a summary
    summary = null;
    flush();
    if (!slash) parts.push({ fold: start(open !== undefined, true), end: false });
    else {
      const fold = end();
      if (fold) parts.push({ fold, end: true });
    }
  }
  if (summary) summary.ok = false; // it ends in another block
  flush();
  return parts;
}

/** Pairs the sections of a block that isn't shown, none of them proved; false if it can't be read at all. */
function pairOnly(html: string, folds: Fold[], start: (open: boolean, ok: boolean) => Fold, end: () => Fold | undefined): boolean {
  for (let at = 0; at < html.length; at = ANY_PIECE.lastIndex) {
    ANY_PIECE.lastIndex = at;
    const m = ANY_PIECE.exec(html);
    if (!m || m[3]) return false; // or a comment that ends sooner in a browser
    const tag = m[2]?.toLowerCase();
    if (tag === "details" && !m[1]) start(false, false);
    else if (tag === "details") {
      const fold = end();
      if (fold) fold.ok = false;
    } else if (tag === "summary" && folds.length) folds.at(-1)!.ok = false;
  }
  return true;
}

/** Follows the sections a top-level block opens and closes: `open` holds those open, outermost first. */
export function trackFolds(block: Node, open: Node[]): void {
  if (block.type !== "custom_block" || block.onEnter !== "") return;
  for (let c = block.firstChild; c; c = c.next) {
    if (c.onEnter === FOLD || c.onEnter === FOLD_OPEN) open.push(c);
    else if (c.onEnter === FOLD_END) open.pop();
  }
}

/** A block of fixed tags around `text`. */
function holding(onEnter: string, onExit: string, text: string): Node {
  const n = custom("custom_block", onEnter, onExit);
  const t = new Node("text");
  t.literal = text;
  n.appendChild(t);
  return n;
}

/** Raw HTML's text as it shows: its spaces as one, its character references decoded. */
function decoded(html: string): string {
  const seen = new Map<string, string>();
  const read = (reference: string): string => {
    let is = seen.get(reference);
    if (is === undefined) {
      // As commonmark.js decodes one: on its own, it's nothing but text.
      is = "";
      for (let t = new Parser().parse(reference).firstChild!.firstChild; t; t = t.next) is += t.literal ?? "";
      seen.set(reference, is);
    }
    return is;
  };
  return html.replace(/[ \t\r\n]+/g, " ").trim().replace(/&[#A-Za-z0-9]+;/g, read);
}
