import type { Node } from "commonmark";
import { parseGfm } from "../../../src/core/gfm.js";
import { regroupAdmonitions } from "./admonitions.js";
import { type Change, lineEnd, lineStart } from "./format.js";

// Blocks put into a page's Markdown by the editor (its insert menu, a table pasted from a
// spreadsheet), and the page view's own reading of the result, which says whether they'd be drawn.
// Only the edit chunk imports this.

/** The page as the page view reads it (markdown.ts), before its links are rewritten. */
export function pageTree(markdown: string): Node {
  const doc = parseGfm(markdown);
  regroupAdmonitions(doc, markdown);
  return doc;
}

/** The first and last lines (1-based) a block is on, where the parser says. */
export function linesOf(node: Node): readonly [first: number, last: number] | null {
  const at = node.sourcepos as Node["sourcepos"] | undefined;
  return at ? [at[0][0], at[1][0]] : null;
}

/**
 * `root` as text that differs wherever the page would show something else, but for whether a list
 * is spaced out; `skip` (a table that's new, or being changed) left out.
 */
export function reading(root: Node, skip?: Node): string {
  let out = "";
  const walker = root.walker();
  for (let e = walker.next(); e; e = walker.next()) {
    const n = e.node;
    if (n === skip) {
      walker.resumeAt(n, false);
      walker.next();
    } else out += e.entering ? `${JSON.stringify([n.type, n.literal, n.destination, n.title, n.info, n.level, n.onEnter, n.listType, n.listStart])};` : "/;";
  }
  return out;
}

/** Something typed, to see what the page makes of it. */
export const WORD = "word";

/**
 * How the page reads around a word put at `at`, where that's a paragraph of its own; null where it isn't.
 * An alert or an admonition with nothing in it yet shows otherwise once it has something. `read` is how it's read.
 */
export function withWord(doc: string, at: number): string | null;
export function withWord<T>(doc: string, at: number, read: (root: Node, skip: Node) => T): T | null;
export function withWord(doc: string, at: number, read: (root: Node, skip: Node) => unknown = reading): unknown {
  const tree = pageTree(doc.slice(0, at) + WORD + doc.slice(at));
  const line = doc.slice(0, at).split("\n").length;
  const walker = tree.walker();
  for (let e = walker.next(); e; e = walker.next()) {
    const { node } = e;
    if (e.entering && node.type === "paragraph" && linesOf(node)?.[1] === line && node.firstChild?.literal === WORD) return read(tree, node);
  }
  return null;
}

/** Whether `now` is `was` with one run of something put in it. */
export function onlyAdds(was: string, now: string): boolean {
  // The longest start they share, by halves: a page's reading is long, and `/` waits for this.
  let [start, not] = [0, was.length + 1];
  while (not - start > 1) {
    const mid = (start + not) >> 1;
    if (now.startsWith(was.slice(start, mid), start)) start = mid;
    else not = mid;
  }
  return now.length >= was.length && now.endsWith(was.slice(start));
}

/** What stands before a line's own text: quote marks, list markers and whitespace. */
const PREFIX = /^(?:[ \t]*(?:>|(?:[-*+]|\d{1,9}[.)])(?=[ \t]|$)))*[ \t]*/;
const marks = (line: string) => line.split(">").length;
/** Blank to a block that `prefix` stands before: with more quote marks than that, it's a line of a quote beside it. */
const isBlank = (line: string, prefix: string) => /^[\s>]*$/.test(line) && marks(line) <= marks(prefix);

/**
 * `lines` as a block of its own in place of `doc[from, to)` (on one line, with nothing but
 * whitespace after it, which goes too). Inside a list or a quote each line gets what keeps it
 * there, and a blank line goes between the block and what isn't blank around it. `typedIn` is an
 * empty line the cursor goes on: it gets that too, or the first letter would be outside. `starts`
 * are the offsets, in the new text, where each of the lines starts.
 */
export function asBlock(doc: string, from: number, to: number, lines: readonly string[], typedIn = -1): { change: Change; text: string; starts: number[] } {
  const [start, end] = [lineStart(doc, from), lineEnd(doc, to)];
  const lead = doc.slice(start, from);
  const own = PREFIX.exec(lead)![0];
  // The next lines': a list item's go under its text, so its marker is spaces.
  const prefix = own.replace(/[^\s>]/g, " ");
  const empty = prefix.trimEnd();
  let before = "";
  if (own.length < lead.length) before = `\n${empty}\n${prefix}`; // after the line's text
  else if (own === prefix && start > 0 && !isBlank(doc.slice(lineStart(doc, start - 1), start - 1), prefix)) before = `\n${prefix}`;
  const next = end < doc.length ? doc.slice(end + 1, lineEnd(doc, end + 1)) : "";
  const starts: number[] = [];
  let insert = before;
  for (const [i, line] of lines.entries()) {
    if (i > 0) insert += line || i === typedIn ? `\n${prefix}` : `\n${empty}`;
    starts.push(from + insert.length);
    insert += line;
  }
  if (!isBlank(next, prefix)) insert += `\n${empty}`;
  return { change: { from, to: end, insert }, text: doc.slice(0, from) + insert + doc.slice(end), starts };
}
