// commonmark.js's parser, with a link destination and a link title read in linear time, two steps of its block
// parse on a list nested deep, its code fence check on a line of backticks, and an ATX
// heading's closing sequence on a run of spaces or tabs. Everything core parses markdown with
// goes through it
// (redaction, lint, adopt, and `parseGfm`, which the web app renders pages from); the test
// oracles keep commonmark.js's own.
//
// commonmark.js reads a plain destination (after `](`, or a definition's `]:`) by scanning on
// to the first space, or to the `)` that closes it with its parentheses balanced, and gives up
// when it gets neither. One that never closes is scanned again from every `](` after it:
// `[a](` repeated was quadratic (32 KB: 1.2 s for one parse), and redaction parses a page
// several times over (64 KB: 10 s; 256 KB: 165 s). Here a scan that stops within SHORT
// characters (most do) is left to commonmark.js, which reads it no further. A longer one
// reads its run of text with no space once, the first time a scan starts in it, into where a
// scan from each place in it would stop; a scan that would give up is answered from that.
// One that would succeed is left to commonmark.js's own code, so every destination it returns
// is commonmark.js's: the link it makes consumes the text scanned (a `)` ends it), or, stopped
// by a space, it's the only scan in its run to succeed there. Which way a scan goes changes
// only how long it takes (the tree is compared with commonmark.js's on random text,
// test/commonmark.test.ts).
//
// A link's title, after its destination. commonmark.js's regex for one reads an escape two ways:
// `\!` is a backslash and a punctuation mark, and a backslash and anything else. So a title with no
// closing quote is tried every way there is to read its escapes, twice as many for each: `[a](b "`
// and 24 escapes took 0.5 s, and 40 would take hours (found by the storage fuzz, 2026-12-31). Here a
// regex that takes the same titles and reads each escape one way is asked first. Where it finds none,
// there's none; where it finds one, commonmark.js's own reads it, at the first try.
//
// A thematic break, asked at each level of a list. At each block start on a line,
// commonmark.js asks whether the rest of the line is a thematic break, with a regex that reads
// to the end a run of one mark, spaces and tabs (`- - - … x`). A list nested on one line asks
// once a level: `- ` repeated was quadratic (32 KB: 2.5 s; 128 KB, through the web app's page
// view: 26 s). A break of a mark is the mark, then only marks, spaces and tabs to the end, three
// marks or more; so it can start only in the run of those that ends the line, up to its third
// mark from the end, and that's read once a line. Where no break can start, the start says no,
// as commonmark.js's would. Where one can, commonmark.js's own start decides: it reads the line
// only if it isn't indented, and then finds the break, which ends the line; so that's once a
// line too. (The run's start is what keeps this linear: `- ` repeated, then `x - - -`, has a
// run where a break can start, after every level. Its end spares two reads a line at most.)
//
// A code fence of backticks, on a line of them. At a block start that isn't indented,
// commonmark.js asks whether the rest of the line opens a fenced code block; for backticks, with
// `` ^`{3,}(?!.*`) ``: three or more, and no backtick after them before the line ends (a backtick
// fence's info string can't hold one). The regex takes the whole run, and where a backtick
// follows, gives the run back one backtick at a time, reading to the line's end after each: a
// line of backticks, then text and a backtick, was quadratic in one test of it (64 KB: 1.8 s). A
// shorter run is always followed by a backtick, the next of the run, so the regex matches the
// whole run or nothing, and the whole run only if no backtick follows it before the line ends
// (`.` stops at a line break, and at U+2028 and U+2029 too). So where a backtick follows the run,
// the start says no, as commonmark.js's would, having read the line to that backtick. Elsewhere
// commonmark.js's own start decides, and reads the line once: where it matches, it does at the
// first try. At a backtick it's asked once a line: no container starts at one, so after it the
// rest of the line is a leaf's (text, or indented code). Anywhere else it's left to
// commonmark.js unread, so each level of a list nested on one line costs nothing more.
//
// A blank line after a list nested deep. For each line, commonmark.js walks every block left
// open, from the document down, to see which the line continues. A list item continues past a
// blank line without reading any of it, so each blank line after a list nested deep walked
// every level: `1. ` repeated, then blank lines, was quadratic (64 KB: 38 s). Here a blank line
// right after another one, with the same block open deepest, isn't walked: it would do what the
// one before did. That one closed every block it didn't continue, and whether a block continues
// past a blank line turns on nothing a blank line changes (the block's type, whether an item
// has content, which kind of raw HTML it is). No block starts on a blank line. So what's left
// is the line's number and length, and the line itself where the block open deepest takes
// lines: a code block or raw HTML in a list item takes `\n`, since the item has moved past the
// line's spaces and tabs. One at the top takes what's past its indent, so that's left to
// commonmark.js (it's one level deep).
//
// An ATX heading's closing sequence. Once it has found a heading, commonmark.js's start strips
// the `#`s that may close it off its text, with `/^[ \t]*#+[ \t]*$/` and then
// `/[ \t]+#+[ \t]*$/`. The second isn't anchored at the start, so it's tried from each space or
// tab of a run, and where no `#`s follow the run to the line's end, each try reads the run to
// its end: a heading line with a long run of spaces or tabs was quadratic (64 KB: 5 s a parse).
// Both are anchored at the end, so what they strip is read from the end once: the spaces and
// tabs that end the text, the `#`s before them, and the spaces and tabs before those
// (`withoutClosingSequence`, compared with the two regexes on every short text and random long
// ones). What's slow is the start's work once it has matched, so asking first can't help: core's
// heading start is commonmark.js's with that strip, and takes its place only where, alone, it
// reads a probe of headings as commonmark.js's own start does.
//
// The inline parser's `parseLinkDestination`, `parseLinkTitle`, `subject` and `pos`, and the block parser's
// `blocks`, `blockStarts`, `incorporateLine`, `addLine`, `tip` and line fields, and the methods
// the heading start calls, are commonmark.js internals (0.31). If one of the functions or tables
// is missing, that step is commonmark.js's own; an upgrade that changes what one does fails the
// tree tests, and one that drops a step the input-size tests. The thematic-break, fenced-code and
// ATX heading starts are found by what they do, not where they stand.

import { Parser as CommonMarkParser, type ParserOptions } from "commonmark";

/** The inline parser's internals this reads. */
type InlineParser = {
  subject: string;
  pos: number;
  parseLinkDestination: (this: InlineParser) => string | null;
  parseLinkTitle: (this: InlineParser) => string | null;
};

/** A block, as the block parser holds it. */
type Block = { type: string; _parent: Block | null; _string_content: string | null; level?: number };
/** A block start: 0 if none starts here, 1 if a container does, 2 if a leaf does. */
type BlockStart = (parser: BlockParser, container: Block) => number;
/** The block parser's internals this reads. */
type BlockParser = {
  inlineParser: Partial<InlineParser>;
  blocks: Record<string, { acceptsLines: boolean } | undefined>;
  blockStarts: BlockStart[];
  incorporateLine: (this: BlockParser, line: string) => void;
  addLine: (this: BlockParser) => void;
  advanceNextNonspace: (this: BlockParser) => void;
  advanceOffset: (this: BlockParser, count: number, columns: boolean) => void;
  closeUnmatchedBlocks: (this: BlockParser) => void;
  addChild: (this: BlockParser, tag: string, offset: number) => Block;
  tip: Block;
  currentLine: string;
  offset: number;
  nextNonspace: number;
  indented: boolean;
  partiallyConsumedTab: boolean;
  lineNumber: number;
  lastLineLength: number;
};

export class Parser extends CommonMarkParser {
  constructor(options?: ParserOptions) {
    super(options);
    // commonmark.js's `Parser` returns a plain object, which is `this` here.
    const parser = this as unknown as Partial<BlockParser>;
    linearDestinations(parser.inlineParser);
    linearTitles(parser.inlineParser);
    linearBlockStarts(parser);
    linearBlankLines(parser);
  }
}

const LESS_THAN = 0x3c;
const BACKSLASH = 0x5c;
const OPEN = 0x28;
const CLOSE = 0x29;
/** commonmark.js's whitespace (`reWhitespaceChar`): a scan stops at one. */
const isSpace = (c: number) => c === 0x20 || (c >= 0x09 && c <= 0x0d);
/** ASCII punctuation, what a backslash escapes (`ESCAPABLE`): `\(` and `\)` count for nothing. */
const isPunctuation = (c: number) => (c >= 0x21 && c <= 0x2f) || (c >= 0x3a && c <= 0x40) || (c >= 0x5b && c <= 0x60) || (c >= 0x7b && c <= 0x7e);
/** How far a scan is read before its run is: most destinations end well before. */
const SHORT = 128;
/** Not where a character or an escape starts, in a run read from its start. */
const INSIDE = -0x80000000;

/**
 * A run of `subject` with no space, `[start, end)`, read from `start`. `depth[k]`: the
 * parentheses open before `start + k`, counted from `start` (`depth[end - start]`, at its
 * end), or INSIDE where an escape's second character stands. `stop[k]`: where a scan from
 * `start + k` stops, the first `)` that closes at its depth, or `end`.
 */
type Run = { subject: string; start: number; end: number; depth: Int32Array; stop: Int32Array };

/**
 * Whether a scan from `pos`, stepped as commonmark.js steps it, stops within SHORT
 * characters: at a space, at the `)` that closes it, or at the end. Then commonmark.js's own
 * scan reads no further than this one did.
 */
function endsSoon(subject: string, pos: number): boolean {
  const limit = Math.min(subject.length, pos + SHORT);
  let d = 0;
  let i = pos;
  while (i < limit) {
    const c = subject.charCodeAt(i);
    if (c === BACKSLASH && i + 1 < subject.length && isPunctuation(subject.charCodeAt(i + 1))) {
      i += 2;
      continue;
    }
    if (isSpace(c) || (c === CLOSE && d === 0)) return true;
    if (c === OPEN) d++;
    else if (c === CLOSE) d--;
    i++;
  }
  return i >= subject.length;
}

function readRun(subject: string, start: number): Run {
  let end = start;
  while (end < subject.length && !isSpace(subject.charCodeAt(end))) end++;
  const n = end - start;
  const depth = new Int32Array(n + 1).fill(INSIDE);
  const closes = new Uint8Array(n);
  let d = 0;
  // As commonmark.js steps: an escape is two characters, and no space is escaped, so one
  // never runs past `end`.
  for (let i = start; i < end; ) {
    depth[i - start] = d;
    const c = subject.charCodeAt(i);
    if (c === BACKSLASH && i + 1 < subject.length && isPunctuation(subject.charCodeAt(i + 1))) {
      i += 2;
      continue;
    }
    if (c === OPEN) d++;
    else if (c === CLOSE) {
      closes[i - start] = 1;
      d--;
    }
    i++;
  }
  depth[n] = d;
  // Going back from the end: the nearest `)` at each depth. Depth moves one at a time, so
  // the nearest at a scan's own depth is the first that would close it.
  const stop = new Int32Array(n);
  const nearest = new Map<number, number>();
  for (let k = n - 1; k >= 0; k--) {
    if (depth[k] === INSIDE) continue;
    if (closes[k]) nearest.set(depth[k]!, start + k);
    stop[k] = nearest.get(depth[k]!) ?? end;
  }
  return { subject, start, end, depth, stop };
}

function linearDestinations(inline: Partial<InlineParser> | undefined): void {
  const scan = inline?.parseLinkDestination;
  if (!inline || typeof scan !== "function") return;
  // The run last read, for the subject it was read from (each paragraph is one, and each
  // definition read off a paragraph's start).
  let run: Run | undefined;
  inline.parseLinkDestination = function () {
    const { subject, pos } = this;
    // An angle destination is matched by a regex that stops at the next `<`; at a space or
    // the end, commonmark.js gives up at once; and a short one costs it no more than here.
    if (pos >= subject.length || subject.charCodeAt(pos) === LESS_THAN || isSpace(subject.charCodeAt(pos)) || endsSoon(subject, pos)) return scan.call(this);
    // Read from this subject, or from one the same (kept as this one, so the next check is
    // one comparison, not one of the whole text).
    if (run?.subject === subject) run.subject = subject;
    else run = undefined;
    if (!run || pos < run.start || pos >= run.end) run = readRun(subject, pos);
    const k = pos - run.start;
    const d = run.depth[k]!;
    // Inside an escape (a scan never starts there: one follows a `(`, `:` or space): as written.
    if (d === INSIDE) return scan.call(this);
    // Closed by a `)`, or balanced at the run's end: commonmark.js reads it.
    if (run.stop[k]! < run.end || run.depth[run.end - run.start] === d) return scan.call(this);
    // Unbalanced at a space or the end: commonmark.js gives up there, as here.
    this.pos = run.end;
    return null;
  };
}

/** commonmark.js's `reLinkTitle`, each escape read one way: a backslash, then any character. */
const TITLE = /"(?:\\[^]|[^\\"\0])*"|'(?:\\[^]|[^\\'\0])*'|\((?:\\[^]|[^\\()\0])*\)/y;

function linearTitles(inline: Partial<InlineParser> | undefined): void {
  const read = inline?.parseLinkTitle;
  if (!inline || typeof read !== "function") return;
  inline.parseLinkTitle = function () {
    TITLE.lastIndex = this.pos;
    return TITLE.test(this.subject) ? read.call(this) : null;
  };
}

const SPACE = 0x20;
const TAB = 0x09;
/** What a thematic break is made of: `*`, `_` or `-`. */
const MARKS = [0x2a, 0x5f, 0x2d];

/**
 * Where in `line` a thematic break of `mark` can start, `[from, to]` (none if `to < from`):
 * from the start of the run of marks, spaces and tabs that ends the line, to its third mark
 * from the end. commonmark.js's `reThematicBreak` (`^(?:-[ \t]*){3,}$` for `-`) is the mark,
 * then only marks, spaces and tabs to the end, three marks or more.
 */
function breakSpan(line: string, mark: number): [number, number] {
  let to = -1;
  let marks = 0;
  let from = line.length;
  for (; from > 0; from--) {
    const c = line.charCodeAt(from - 1);
    if (c === mark) {
      if (++marks === 3) to = from - 1;
    } else if (c !== SPACE && c !== TAB) break;
  }
  return [from, to];
}

/**
 * A line that opens each kind of block, three thematic breaks between them, and before the
 * fence that opens, two that can't: a backtick follows the run, at once and past a space.
 */
const PROBE = "***\n- a\n> b\n# c\n```d`\n``` d `\n```\nd\n<div>\n    e\n1. f\ng\n===\n- - -\n_ _ _\n";
/** The probe, read by the thematic-break start alone: the rest is one paragraph. */
const BREAKS = "thematic_break paragraph thematic_break thematic_break";
/** The probe, read by the fenced-code start alone: the fences that can't open are text. */
const FENCES = "paragraph code_block";

/**
 * ATX headings whose text ends in `#`s: after a space, after a tab, after no space, after a
 * space of another kind, as the whole text, and with text after them; one of six `#`s and no
 * text; then lines that aren't headings (seven `#`s, no space after the `#`, indented).
 */
const HEADINGS = "# a #\n##\tb\t##\t\n### c#\n# d\u00a0#\n#### #\n##### e ### f\n######\n####### g\n#h\n    # i\n";
/** The heading probe, read by the ATX heading start alone: each heading's level and text. */
const HEADED = '1"a" 2"b" 3"c#" 1"d\u00a0#" 4"" 5"e ### f" 6"" paragraph';

/**
 * What each block start reads `probe` as, alone (null if it throws): each block's type, or a
 * heading's level and text, the literals of its children (the probe's headings hold only plain
 * text, so each reads as one text node).
 */
function readsAlone(starts: BlockStart[], probe = PROBE): (string | null)[] {
  return starts.map((start) => {
    try {
      const parser = new CommonMarkParser();
      (parser as unknown as BlockParser).blockStarts = [start];
      const read: string[] = [];
      for (let n = parser.parse(probe).firstChild; n; n = n.next) {
        let text = "";
        for (let c = n.firstChild; c; c = c.next) text += c.literal ?? "";
        read.push(n.type === "heading" ? `${n.level}${JSON.stringify(text)}` : n.type);
      }
      return read.join(" ");
    } catch {
      return null;
    }
  });
}

/** The one block start that alone reads the probe as `expected`, found by what it does. */
function startReading(reads: (string | null)[], expected: string): number | undefined {
  const found = reads.flatMap((read, i) => (read === expected ? [i] : []));
  return found.length === 1 ? found[0] : undefined;
}

// The line last asked about, and its span for each mark, read the first time it's asked. A
// span is the line's alone, so this is every parser's.
let line: string | undefined;
let spans: ([number, number] | undefined)[] = [];

/** Whether a thematic break can start at `pos` in `text`. */
function canBreak(text: string, pos: number): boolean {
  const k = MARKS.indexOf(text.charCodeAt(pos));
  if (k < 0) return false;
  if (line !== text) spans = [];
  // The same text, or one alike: kept as this one, so the next check is one comparison.
  line = text;
  const [from, to] = (spans[k] ??= breakSpan(text, MARKS[k]!));
  return from <= pos && pos <= to;
}

const BACKTICK = 0x60;
/**
 * Where commonmark.js's `.` stops: a line break, or a line or paragraph separator. It splits lines
 * at `\n` and `\r` first, so a line holds neither; they're here so this stops where `.` does.
 */
const isLineEnd = (c: number) => c === 0x0a || c === 0x0d || c === 0x2028 || c === 0x2029;

/**
 * Whether a fence of backticks can open at `pos` in `text`, as far as one scan tells: not if a
 * backtick follows the run there before the line ends. commonmark.js's `reCodeFence`
 * (`` ^`{3,}(?!.*`) ``) then matches no length of the run.
 */
function canFence(text: string, pos: number): boolean {
  let i = pos;
  while (i < text.length && text.charCodeAt(i) === BACKTICK) i++;
  // Not a backtick: commonmark.js's start answers at once. Read on, each level of a list
  // nested on one line would read the line (and a tilde fence's info may hold a backtick).
  if (i === pos) return true;
  for (; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c === BACKTICK) return false;
    if (isLineEnd(c)) break;
  }
  return true;
}

const HASH = 0x23;
const isSpaceOrTab = (c: number) => c === SPACE || c === TAB;

/**
 * An ATX heading's text without its closing sequence, as commonmark.js's
 * `.replace(/^[ \t]*#+[ \t]*$/, "").replace(/[ \t]+#+[ \t]*$/, "")` leaves it, read once from
 * the end: the spaces and tabs that end it, the `#`s before them, and the spaces and tabs
 * before those.
 */
export function withoutClosingSequence(text: string): string {
  let end = text.length;
  while (end > 0 && isSpaceOrTab(text.charCodeAt(end - 1))) end--;
  let hashes = end;
  while (hashes > 0 && text.charCodeAt(hashes - 1) === HASH) hashes--;
  let start = hashes;
  while (start > 0 && isSpaceOrTab(text.charCodeAt(start - 1))) start--;
  // No `#`s at the end: neither regex matches.
  if (hashes === end) return text;
  // Nothing before them but spaces and tabs: the first takes it all.
  if (start === 0) return "";
  // A space or tab before them: the second takes them from the first of those. None: the second
  // finds nothing (any shorter run of the `#`s has a `#` before it).
  return start === hashes ? text : text.slice(0, start);
}

/** commonmark.js's ATX heading marker (`reATXHeadingMarker`). */
const ATX_MARKER = /^#{1,6}(?:[ \t]+|$)/;

/** commonmark.js's ATX heading start, with its closing sequence stripped in one pass. */
const atxHeading: BlockStart = (p) => {
  const match = p.indented ? null : ATX_MARKER.exec(p.currentLine.slice(p.nextNonspace));
  if (!match) return 0;
  p.advanceNextNonspace();
  p.advanceOffset(match[0].length, false);
  p.closeUnmatchedBlocks();
  const heading = p.addChild("heading", p.nextNonspace);
  heading.level = match[0].trim().length;
  heading._string_content = withoutClosingSequence(p.currentLine.slice(p.offset));
  p.advanceOffset(p.currentLine.length - p.offset, false);
  return 2;
};

/**
 * commonmark.js's block starts (every parser's), and a copy whose thematic-break start asks
 * `canBreak` first, whose fenced-code start asks `canFence`, and whose ATX heading start is
 * `atxHeading`; null if none is found.
 */
let blockStarts: { theirs: BlockStart[]; ours: BlockStart[] } | null | undefined;

function askingFirst(starts: BlockStart[] | undefined): typeof blockStarts {
  if (!Array.isArray(starts) || !starts.every((s) => typeof s === "function")) return null;
  const reads = readsAlone(starts);
  const ours = [...starts];
  const ask = (expected: string, can: (text: string, pos: number) => boolean) => {
    const at = startReading(reads, expected);
    if (at === undefined) return;
    const opens = starts[at]!;
    ours[at] = (p, container) => (can(p.currentLine, p.nextNonspace) ? opens(p, container) : 0);
  };
  ask(BREAKS, canBreak);
  ask(FENCES, canFence);
  const heading = headingStartFor(starts, atxHeading);
  if (heading !== undefined) ours[heading] = atxHeading;
  return ours.some((start, i) => start !== starts[i]) ? { theirs: starts, ours } : null;
}

/**
 * Where commonmark.js's ATX heading start stands in `starts`, if `start` may take its place:
 * the one start that alone reads the heading probe as `HEADED`, where `start` alone does too.
 * The heading start is replaced, not asked first: what's slow is how it strips a heading it has
 * found. So core's takes its place only if it reads the probe as commonmark.js's does, which it
 * can't without the internals it calls (it throws, and reads as null).
 */
export function headingStartFor(starts: BlockStart[], start: BlockStart): number | undefined {
  const at = startReading(readsAlone(starts, HEADINGS), HEADED);
  return at !== undefined && readsAlone([start], HEADINGS)[0] === HEADED ? at : undefined;
}

function linearBlockStarts(parser: Partial<BlockParser>): void {
  if (blockStarts === undefined) blockStarts = askingFirst(parser.blockStarts);
  if (blockStarts && parser.blockStarts === blockStarts.theirs) parser.blockStarts = blockStarts.ours;
}

/** A blank line, to commonmark.js: only spaces and tabs. */
const BLANK = /^[ \t]*$/;

function linearBlankLines(parser: Partial<BlockParser>): void {
  const incorporate = parser.incorporateLine;
  if (typeof incorporate !== "function" || typeof parser.addLine !== "function" || typeof parser.blocks !== "object") return;
  // The block a blank line left open deepest, until a line that isn't blank.
  let after: Block | undefined;
  parser.incorporateLine = function (ln) {
    const blank = BLANK.test(ln);
    const tip = this.tip;
    const block = this.blocks[tip.type];
    if (blank && tip === after && block && (!block.acceptsLines || tip._parent?.type === "item")) {
      this.lineNumber += 1;
      this.currentLine = ln;
      if (block.acceptsLines) {
        // Added as commonmark.js adds it, from where the item left the line: past its spaces
        // and tabs, so `\n`.
        this.offset = ln.length;
        this.partiallyConsumedTab = false;
        this.addLine();
      }
      this.lastLineLength = ln.length;
      return;
    }
    incorporate.call(this, ln);
    after = blank ? this.tip : undefined;
  };
}
