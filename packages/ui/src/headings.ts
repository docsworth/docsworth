/// <reference path="./github-slugger.d.ts" />
import type { Node } from "commonmark";
import GithubSlugger from "github-slugger";

// Headings and fragments in page text, read without backtracking: page text is untrusted, and
// a regex that backtracks on a run of spaces hangs every tab that shows the page.

/** A line terminator to a regex's `.`: what an opening heading's text can't cross. */
const isTerminator = (c: string | undefined) => c === "\n" || c === "\r" || c === "\u2028" || c === "\u2029";
const isBlank = (c: string | undefined) => c === " " || c === "\t";
/** JS `\s`. */
const SPACE = /\s/;

/** Where the line that starts at `from` ends (its terminator), and how long its `\r?\n` is, if it ends in one. */
function lineEnd(text: string, from: number): { end: number; eol: number | null } {
  let end = from;
  while (end < text.length && !isTerminator(text[end])) end++;
  if (end === text.length) return { end, eol: 0 };
  if (text[end] === "\n") return { end, eol: 1 };
  if (text[end] === "\r" && text[end + 1] === "\n") return { end, eol: 2 };
  return { end, eol: null };
}

/**
 * The heading's text between `#` (at `hash`) and the line's end (`end`), as a lazy `(.+?)` after
 * `#[ \t]+` reads it: it ends as early as the rest of the line may follow it, and `[ \t]+` gives
 * up a space only when nothing else is left to be the text. `earliest(min)` is the first point at
 * or after `min` from which the rest of the line may follow the text.
 */
function headingText(text: string, hash: number, end: number, earliest: (min: number) => number): string | null {
  let run = hash + 1;
  while (run < end && isBlank(text[run])) run++;
  const spaces = run - hash - 1;
  if (spaces === 0) return null;
  // With every space taken, the text starts at `run`; with none left after them, one space is the text.
  if (run < end) return text.slice(run, earliest(run + 1));
  return spaces >= 2 ? text.slice(end - 1, end) : null;
}

/**
 * The line the page view drops: a first line `# <title>` (after any whitespace) whose text, less
 * a closing run of `#`, is the page's title. The same as `/^\s*#[ \t]+(.+?)[ \t]*#*[ \t]*(?:\r?\n|$)/`
 * with its first group trimmed and compared, in one pass.
 */
export function titleLine(content: string, title: string): string | null {
  let at = 0;
  while (at < content.length && SPACE.test(content[at]!)) at++;
  if (content[at] !== "#") return null;
  const { end, eol } = lineEnd(content, at + 1);
  if (eol === null) return null;
  // `[ \t]*#*[ \t]*` may end the line from `m` on, and from any point after it: none of its
  // suffixes needs more than it has.
  let m = end;
  while (m > at + 1 && isBlank(content[m - 1])) m--;
  while (m > at + 1 && content[m - 1] === "#") m--;
  while (m > at + 1 && isBlank(content[m - 1])) m--;
  const heading = headingText(content, at, end, (min) => Math.max(m, min));
  return heading !== null && heading.trim() === title.trim() ? content.slice(0, end + eol) : null;
}

/**
 * The text of the heading a page opens with, for the edit screen: after blank lines, `#` indented
 * at most three spaces (four is code), and its text less a closing `#` run after a space or tab
 * (`# Using C#` keeps its `#`, as CommonMark reads it). The same as
 * `/^(?:[ \t]*\r?\n)*[ ]{0,3}#[ \t]+(.+?)(?:[ \t]+#+)?[ \t]*(?:\r?\n|$)/`'s first group, in one pass.
 */
export function firstHeadingText(content: string): string | null {
  let at = 0;
  for (;;) {
    let i = at;
    while (isBlank(content[i])) i++;
    if (content[i] === "\n") at = i + 1;
    else if (content[i] === "\r" && content[i + 1] === "\n") at = i + 2;
    else break;
  }
  let indent = 0;
  while (indent < 4 && content[at + indent] === " ") indent++;
  if (indent > 3 || content[at + indent] !== "#") return null;
  const hash = at + indent;
  const { end, eol } = lineEnd(content, hash + 1);
  if (eol === null) return null;
  // What may end the line: `[ \t]*` from `blanks` on, or a space or tab run, a `#` run and
  // `[ \t]*` (the closing sequence) from `opens` up to the `#`s, not into them.
  let blanks = end;
  while (blanks > hash + 1 && isBlank(content[blanks - 1])) blanks--;
  let hashes = blanks;
  while (hashes > hash + 1 && content[hashes - 1] === "#") hashes--;
  let opens = hashes;
  while (opens > hash + 1 && isBlank(content[opens - 1])) opens--;
  const closing = hashes < blanks && opens < hashes;
  return headingText(content, hash, end, (min) => (closing && min <= hashes - 1 ? Math.max(opens, min) : Math.max(blanks, min)));
}

/**
 * What a heading's id, and so a fragment the app will follow or write, may hold: github-slugger's
 * output alphabet (letters, marks, numbers, connector punctuation, other symbols and `-`; its only
 * ASCII is `a-z0-9_-`). So no `=`, quote, `&`, `<`, `#`, `%`, whitespace or control, and no lone
 * surrogate: a fragment that starts `t=` is the web app's token, and never fits.
 */
const ID = /^[\p{L}\p{M}\p{N}\p{Pc}\p{So}-]+$/u;
const MAX_ID = 512;
/** Whether `id` may be a heading's id: in the alphabet above, and at most 512 UTF-16 code units. */
export const isHeadingId = (id: string) => id.length <= MAX_ID && ID.test(id);
const fits = isHeadingId;

/** A fragment as written (without its `#`), decoded, if it could name a heading; else null. */
export function fragmentOf(raw: string): string | null {
  let decoded: string;
  try {
    decoded = decodeURIComponent(raw);
  } catch {
    return null;
  }
  return fits(decoded) ? decoded : null;
}

/** The `#…` the app writes for a heading's id, encoded; null for one that couldn't be a heading's. */
export function hashFor(id: string): string | null {
  return fits(id) ? `#${encodeURIComponent(id)}` : null;
}

/** Slugs one page's headings: each call returns a slug that call hasn't returned before. */
export type Slug = (text: string) => string;

/** A new slugger for one page: github-slugger 1.5.0, lowercased, as Docusaurus 3 uses it. */
export function pageSlugger(): Slug {
  const slugger = new GithubSlugger();
  return (text) => slugger.slug(text);
}

/** Whether the `{#` at `at` opens the id Docusaurus's regex would end at `text`'s final `}`. */
function idFrom(text: string, at: number): boolean {
  const end = text.length - 1;
  if (at + 2 >= end) return false; // `{#}`: the id is empty
  for (let i = at + 2; i < end; i++) {
    if (isTerminator(text[i])) return false; // the regex's `.`
    // Every character but the id's first one: no `}` or `{#` may start there.
    if (i > at + 2 && (text[i] === "}" || (text[i] === "{" && text[i + 1] === "#"))) return false;
  }
  return true;
}

/**
 * The explicit id Docusaurus reads at the end of a heading's text (`## Setup {#setup}`), and
 * where its match starts, whitespace before it included; null if there's none. This is what
 * `/\s*\{#(?<id>(?:.(?!\{#|\}))*.)\}$/.exec(text)` finds, in one pass: that regex is quadratic
 * on a run of whitespace. An id may start with `}` or `{#`, so the leftmost match opens at the
 * last `{#`, or two before it when the text there is `{#{#`. As Docusaurus 3.10 reads it, the
 * id is trimmed, and a blank one is none.
 */
export function explicitId(text: string): { id: string; index: number } | null {
  if (!text.endsWith("}")) return null;
  const last = text.lastIndexOf("{#");
  if (last < 0) return null;
  let at = -1;
  if (last >= 2 && text[last - 2] === "{" && text[last - 1] === "#" && idFrom(text, last - 2)) at = last - 2;
  else if (idFrom(text, last)) at = last;
  const id = at < 0 ? "" : text.slice(at + 2, -1).trim();
  if (!id) return null;
  let index = at;
  while (index > 0 && SPACE.test(text[index - 1]!)) index--;
  return { id, index };
}

/** A heading's leaves in order, with the length each adds to its text (mdast-util-to-string's). */
function leavesOf(heading: Node): { node: Node; length: number }[] {
  const leaves: { node: Node; length: number }[] = [];
  const w = heading.walker();
  for (let e = w.next(); e; e = w.next()) {
    if (!e.entering) continue;
    const { node } = e;
    if (node.type === "text" || node.type === "code") leaves.push({ node, length: node.literal?.length ?? 0 });
    else if (node.type === "softbreak") leaves.push({ node, length: 1 });
    // A hard break adds nothing, nor does raw HTML: `<kbd>Ctrl</kbd>` reads as `Ctrl`.
    else if (node.type === "linebreak" || node.type === "html_inline") leaves.push({ node, length: 0 });
  }
  return leaves;
}

/**
 * Takes `count` code units off the end of a heading's text, leaf by leaf, as Docusaurus takes
 * the id off its last text: a node left empty goes, and so does each ancestor it leaves empty
 * (`## x [{#a}](b.md)` loses the link, as in Docusaurus).
 */
function cutEnd(heading: Node, leaves: { node: Node; length: number }[], count: number): void {
  for (let i = leaves.length - 1; i >= 0 && count > 0; i--) {
    const { node, length } = leaves[i]!;
    if (length > count) {
      node.literal = node.literal!.slice(0, length - count);
      return;
    }
    count -= length;
    let gone = node;
    while (gone.parent && gone.parent !== heading && !gone.prev && !gone.next) gone = gone.parent;
    gone.unlink();
  }
}

/**
 * Gives a page's headings Docusaurus's ids, in document order, and cuts an explicit `{#id}` from
 * the heading's text. Headings in lists, quotes and boxes count; an admonition's title isn't a
 * heading. An h1 gets no id but its slug is counted, and so are the slugs of `before`'s headings
 * (the title line the page view drops), first. An id is kept only if it may be a heading's
 * (`isHeadingId`); one that may not is still counted, or still cut, so later ids don't move.
 * Returns each h2–h6's id by node.
 */
export function assignHeadingIds(doc: Node, opts: { before?: Node; slug?: Slug } = {}): Map<Node, string> {
  const slug = opts.slug ?? pageSlugger();
  const ids = new Map<Node, string>();
  for (const root of opts.before ? [opts.before, doc] : [doc]) {
    const headings: Node[] = [];
    const w = root.walker();
    for (let e = w.next(); e; e = w.next()) if (e.entering && e.node.type === "heading") headings.push(e.node);
    for (const heading of headings) {
      const leaves = leavesOf(heading);
      let text = "";
      for (const { node, length } of leaves) text += length === 0 ? "" : node.type === "softbreak" ? "\n" : node.literal!;
      const explicit = explicitId(text);
      if (explicit) cutEnd(heading, leaves, text.length - explicit.index);
      const id = explicit ? explicit.id : slug(text);
      if (root === doc && heading.level >= 2 && isHeadingId(id)) ids.set(heading, id);
    }
  }
  return ids;
}

/** Where a navigation asks a page to scroll: a heading's id, or "" for the top of the page. */
export interface Target {
  /** The id of the page the target belongs to: no other page may take it. */
  page: string;
  fragment: string;
  /** New for each navigation that sets a target, so the same `#x` twice scrolls twice. */
  key: number;
  /** Move focus to the heading too, as a browser does for a link within the page. */
  focus?: boolean;
}

/**
 * What an href's fragment asks the page to scroll to: "" for a bare `#`, the decoded fragment if
 * a heading could have it, else null (and null when there's no `#`).
 */
export function hashTarget(href: string): string | null {
  const hash = href.indexOf("#");
  if (hash < 0) return null;
  const raw = href.slice(hash + 1);
  return raw === "" ? "" : fragmentOf(raw);
}
