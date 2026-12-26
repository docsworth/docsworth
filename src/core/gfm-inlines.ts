// GitHub's strikethrough and bare URLs, on commonmark.js's inline parser: what `parseGfm`
// (./gfm.ts) reads a page's text with, so the web app and search's text snippets both have them.
//
// They're read as the inlines are, not afterwards: emphasis would have split `https://x.dev/_a_` by
// then, and an escaped `\~` is a `~` like any other. As cmark-gfm reads them (`gh api markdown`):
//   - Strikethrough is a run of one or two `~`, opened and closed by runs of one length, paired with
//     `*` and `_` in one pass, so the first closer wins (`~~a *b~~ c*`). A longer run is text.
//     (GitHub also looks past a `~` for what stands beside a `*` or `_`: `c~~~*b*`. This doesn't.)
//   - A bare URL is `http://`, `https://`, `www.` or `mailto:` and what follows it, to a space or
//     `<`, less the punctuation that ends a sentence. Never while a `[` is open, so never in a link,
//     and never in code, which isn't read here. A plain email address stays text, unlike GitHub's.
//
// `parseString`, `processEmphasis`, `handleDelim`, `removeDelimiter`, `delimiters`, `brackets`,
// `subject` and `pos` are commonmark.js internals (0.31). If one is missing, inlines are read as
// commonmark.js reads them, and the tests (packages/ui's page-content tests) fail loudly.

import { Node } from "commonmark";
import { custom } from "./gfm-blocks.js";

/** An entry of commonmark.js's delimiter stack: a run of `*`, `_` or `~` that may open or close. */
interface Delimiter {
  cc: number;
  numdelims: number;
  origdelims: number;
  node: Node;
  previous: Delimiter | null;
  next: Delimiter | null;
  can_open: boolean;
  can_close: boolean;
  /** Its place on the stack, given by `processEmphasis`. */
  at?: number;
}
export interface InlineParser {
  parse(block: Node): void;
  parseReference?: (s: string, refmap: Record<string, unknown>) => number;
  subject: string;
  pos: number;
  brackets: object | null;
  delimiters: Delimiter | null;
  handleDelim(cc: number, block: Node): boolean;
  removeDelimiter(d: Delimiter): void;
  parseString(block: Node): boolean;
  processEmphasis(bottom: Delimiter | null): void;
}

const TILDE = 0x7e;
/** The text commonmark.js reads at once: up to a character that may start something (its `reMain`). */
const RUN = /[^\n`[\]\\!<&*_'"]+/y;
/** In such a run, a run of `~`, or where a URL may start. `www.` needs one of these before it. */
const MARK = /~+|(?<![a-zA-Z])[hH][tT][tT][pP][sS]?:\/\/|(?<![^\s*_~(])www\.|(?<![a-zA-Z0-9])mailto:/g;
/** What a text with any of those holds. Most have none, and are read as fast as commonmark.js reads them. */
const ANY_MARK = /~|:\/\/|www\.|mailto:/;

/** Reads strikethrough and bare URLs with `inline`, commonmark.js's inline parser. */
export function readGfmInlines(inline: Partial<InlineParser>): void {
  if (typeof inline.parseString !== "function" || typeof inline.processEmphasis !== "function" || typeof inline.handleDelim !== "function" || typeof inline.removeDelimiter !== "function") return;
  const plain = inline.parseString;
  let subject = ""; // the text last looked through, once for all its runs
  let marked = false;
  inline.parseString = function (this: InlineParser, block) {
    if (this.subject !== subject) marked = ANY_MARK.test((subject = this.subject));
    return (marked ? parseString : plain).call(this, block);
  };
  inline.processEmphasis = processEmphasis;
}

function text(literal: string): Node {
  const n = new Node("text");
  n.literal = literal;
  return n;
}

/** A run of text, with its `~` runs as delimiters and its URLs as links. */
function parseString(this: InlineParser, block: Node): boolean {
  RUN.lastIndex = this.pos;
  const run = RUN.exec(this.subject);
  if (!run) return false;
  const end = RUN.lastIndex;
  let from = this.pos; // where the text not yet given to the block starts
  const flush = (to: number) => {
    if (to <= from) return;
    block.appendChild(text(this.subject.slice(from, to)));
    from = to;
  };
  // Only this run is looked through, with the character before it: the page's rest would be looked
  // through again for each run. A `~` there was escaped, so it's no part of a run here.
  const before = this.subject.slice(Math.max(0, this.pos - 1), this.pos).replace("~", "*");
  const base = this.pos - before.length;
  for (const m of (before + run[0]).matchAll(MARK)) {
    const at = base + m.index;
    if (at < from) continue; // in the URL just read
    if (m[0][0] === "~") {
      if (m[0].length > 2) continue;
      flush(at);
      this.pos = at;
      this.handleDelim(TILDE, block);
      from = this.pos;
      continue;
    }
    const url = this.brackets === null ? urlAt(this.subject, at) : null;
    if (url === null) continue;
    flush(at);
    block.appendChild(linkTo(url, at + url.length, this.subject));
    from += url.length; // which may be past `end`: a URL runs on over `*`, `&` and the like
  }
  flush(end);
  this.pos = from;
  return true;
}

/**
 * The link a bare URL makes. Redacted, one may read `https://…/[restricted page]`: the placeholder
 * is never a link, nor is part of it, so such a URL is text.
 */
function linkTo(url: string, end: number, subject: string): Node {
  PLACEHOLDER_END.lastIndex = end;
  if (/\[restricted$/i.test(url.slice(-11)) && PLACEHOLDER_END.test(subject)) return text(url);
  const link = new Node("link");
  // A `\` stays the address's own character: a browser would read it as a `/`.
  link.destination = (url.startsWith("www.") ? `http://${url}` : url).replaceAll("\\", "%5C");
  link.appendChild(text(url));
  return link;
}

/** As much of a host as cmark-gfm checks: to its first character that isn't ASCII, which it takes. */
const HOST = /[a-z0-9][a-z0-9._-]*|[^\0-\x7f\s\p{P}]/iuy;
const ADDRESS = /mailto:[a-z0-9.+_-]+@[a-z0-9_-]+(?:\.[a-z0-9_-]+)+/iy; // `MARK` found its `mailto:`
const REST = /[^ \t\n\v\f\r<]*/y;
/** The placeholder redaction leaves for a hidden page's link (`RESTRICTED`, ./acl.ts). */
const PLACEHOLDER_END = /\s+page\s*\]/iy;

/** The URL that starts at `at` in `subject`, as GitHub ends one; null if none does. */
function urlAt(subject: string, at: number): string | null {
  const match = (re: RegExp, from: number) => {
    re.lastIndex = from;
    return re.exec(subject)?.[0] ?? null;
  };
  if (subject[at] === "m") {
    const address = match(ADDRESS, at);
    return address && /[a-z]$/i.test(address) ? address : null;
  }
  const start = subject[at] === "w" ? at + 4 : subject.indexOf("//", at) + 2;
  const host = match(HOST, start);
  if (!host) return null;
  // cmark-gfm takes no host with an underscore in its last two parts, except past ten dots (which
  // bounds the cost of one long name with many `www.` in it) or as the text's last character.
  const end = start + host.length;
  const parts = (end === subject.length ? host.slice(0, -1) : host).split(".");
  if (subject.slice(at, end).split(".").length <= 11 && parts.slice(-2).some((p) => p.includes("_"))) return null;
  return trimmed(subject.slice(at, end) + match(REST, end)!);
}

/**
 * A URL without what ends a sentence after it, as cmark-gfm's `autolink_delim` cuts it: punctuation,
 * a `)` while there are more of them than `(`, and a character reference (`&name;`). One pass from
 * the end.
 */
function trimmed(url: string): string {
  let unpaired = 0;
  for (const c of url) unpaired += c === ")" ? 1 : c === "(" ? -1 : 0;
  let end = url.length;
  for (; end > 0; end--) {
    const c = url[end - 1]!;
    if (c === ")") {
      if (unpaired-- <= 0) break;
    } else if (c === ";") {
      let name = end - 1;
      while (name > 0 && /[a-z]/i.test(url[name - 1]!)) name--;
      if (name < end - 1 && url[name - 1] === "&") end = name;
    } else if (!`?!.,:*_~'"`.includes(c)) break;
  }
  return url.slice(0, end);
}

/**
 * commonmark.js's `processEmphasis` (its smart quotes aside), with strikethrough: from the first run
 * that may close, each closer is paired with the nearest opener that fits it. `~` pairs the first
 * opener it finds, and strikes only if the two are of one length; otherwise both are text.
 */
function processEmphasis(this: InlineParser, bottom: Delimiter | null): void {
  // By kind of closer, where the search for its opener stops: none was found below, so none will be.
  // A place, not commonmark.js's delimiter: one that's since been removed would stop no search, and
  // `*~~_a` over and over then takes a time in its length squared.
  const floors = new Map<string, number>();
  let closer: Delimiter | null = null;
  for (let d = this.delimiters; d && d !== bottom; d = d.previous) closer = d;
  for (let d = closer, at = 0; d; d = d.next) d.at = at++;
  while (closer) {
    if (!closer.can_close) {
      closer = closer.next;
      continue;
    }
    const kind = `${closer.cc} ${closer.can_open} ${closer.origdelims % 3}`;
    const floor = floors.get(kind) ?? 0;
    const below = (d: Delimiter | null) => !d || d === bottom || d.at! < floor;
    let opener = closer.previous;
    while (!below(opener) && !fits(opener!, closer)) opener = opener!.previous;
    const next: Delimiter | null = closer.next;
    if (!opener || below(opener)) {
      floors.set(kind, closer.at!);
      if (!closer.can_open) this.removeDelimiter(closer);
      closer = next;
      continue;
    }
    // Nothing between the two can pair with anything outside them now.
    for (let d = closer.previous; d && d !== opener; d = closer.previous) this.removeDelimiter(d);
    const strike = closer.cc === TILDE;
    const used = strike ? closer.numdelims : closer.numdelims >= 2 && opener.numdelims >= 2 ? 2 : 1;
    if (!strike || opener.numdelims === closer.numdelims) {
      wrap(strike ? custom("custom_inline", "<del>", "</del>") : new Node(used === 1 ? "emph" : "strong"), opener.node, closer.node);
      for (const d of [opener, closer]) {
        d.numdelims -= used;
        d.node.literal = d.node.literal!.slice(used);
        if (d.numdelims === 0) d.node.unlink();
      }
    }
    if (strike || opener.numdelims === 0) this.removeDelimiter(opener);
    if (strike || closer.numdelims === 0) {
      this.removeDelimiter(closer);
      closer = next;
    }
  }
  while (this.delimiters && this.delimiters !== bottom) this.removeDelimiter(this.delimiters);
}

/** Whether `opener` may open what `closer` closes: the same mark, and CommonMark's rule of three. */
function fits(opener: Delimiter, closer: Delimiter): boolean {
  if (opener.cc !== closer.cc || !opener.can_open) return false;
  return !((closer.can_open || opener.can_close) && closer.origdelims % 3 !== 0 && (opener.origdelims + closer.origdelims) % 3 === 0);
}

/** Moves the nodes between `from` and `to` into `into`, and puts it there. */
function wrap(into: Node, from: Node, to: Node): void {
  while (from.next && from.next !== to) into.appendChild(from.next);
  from.insertAfter(into);
}
