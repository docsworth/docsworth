import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { join, posix } from "node:path";
import { HtmlRenderer, type Node } from "commonmark";
import { decodeHTML, decodeHTMLStrict } from "entities";
import { Parser } from "./commonmark.js";
import { cellsOf, delimiterRow } from "./gfm.js";
import { isBreakTag } from "./gfm-blocks.js";
import { pageLinks, pageRoute } from "./links.js";
import type { Page, Repo } from "./repo.js";

/**
 * Where a text still names a page, read the way its readers read it. Link redaction
 * (`redactLinks` in acl.ts) runs a precise pass first; this is the sweep after it, and it
 * fails closed: any line that names a hidden page, in any form, is redacted whole.
 *
 * "Names" means a link destination, an HTML attribute, a URL or a path in text that
 * resolves to the page, after the decoding a reader applies:
 *
 * - backslash escapes, and character references (`&#47;`, `&sol;`; numeric ones without
 *   their `;` too, as HTML reads them in attributes; and for `linesWhere`, HTML's legacy names,
 *   `&ordf`, where they stand for a character that isn't ASCII, in views of their own)
 * - percent-encoding, all of it (`%2F` included)
 * - `\` as `/`, as browsers read a relative URL
 * - a line break or tab inside a value, which URL parsing drops, and the quote and list
 *   markers before a continuation line
 *
 * A destination always ends with the page's file name, so the sweep looks only where a
 * hidden page's file name ends. From there it reads every place the reference could
 * start, as CommonMark and HTML allow: after any character that can't be part of a path,
 * back to whitespace (a plain destination holds none), and after the nearest `<`, `"`
 * and `'` before that (angle destinations and quoted attributes may hold spaces). It
 * redacts when any of those names a hidden page, either by resolving from the page as a
 * link would, or, for a URL or a path that resolves nowhere, by ending in a hidden page's
 * repo path, or its path under the knowledge root (two segments or more). The longest
 * such tail decides, so a URL to a visible `team/runbooks/x.md` isn't taken for a hidden
 * `runbooks/x.md`.
 *
 * Paths are folded before they're compared (`fold`): case, Unicode composition and
 * non-ASCII runs. A visible page whose path differs from a hidden one only there is
 * redacted as if hidden.
 *
 * Linear: each file name ending is read back at most REACH characters (past that, the line
 * is redacted without resolving), what a text repeats is resolved once (`Memo`), and a line
 * is decoded once for all the readings that show it alike (`lineReader`).
 *
 * A link to a path under the knowledge root that is no page (one that didn't load, or no
 * file at all) has no name to look for, so a second pass reads every link destination,
 * in any form, and refuses it as the precise pass does (`destinationLines`).
 */

/**
 * Stands for a run of non-ASCII characters, with the ASCII letter or digit a combining
 * mark sits on: one SUB however the run is written (composed or not, an astral character,
 * or a character reference this doesn't decode, which may stand for several). A path runs
 * through it (`café.md`), and one may also start right after it (a curly quote or a
 * no-break space before a path).
 */
const SUB = "\u001a";
// A combining mark: part of the character before it (`e` and U+0301 are `é`).
const MARK = /^\p{M}$/u;
// What a combining mark joins: an ASCII letter or digit.
const BASE = /^[A-Za-z0-9]$/;

/** Appends a non-ASCII character to `out`, as `fold` reads it. */
function foldWide(out: string[], ch: string): void {
  const last = out.length - 1;
  if (last >= 0 && out[last] === SUB) return; // the run goes on
  if (MARK.test(ch) && last >= 0 && BASE.test(out[last]!)) out[last] = SUB;
  else out.push(SUB);
}

/**
 * A text as the sweep compares it: NFC, ASCII letters in lower case (so a path differing
 * only in case, which a case-insensitive file system opens, matches), and each run of
 * other characters as one SUB. So `café` matches whether it's composed, decomposed, or
 * encoded either way. Page paths and texts are both read through this, and a visible
 * page whose path differs from a hidden one only inside such a run is taken for it.
 */
// Inline markup a renderer removes, where it pairs as a renderer pairs it: emphasis,
// strikethrough, code and link text. `knowledge/team/**secret.md**` shows
// `knowledge/team/secret.md`; a lone `_` (`_secret.md`) shows as written, and so does
// `_` between letters or digits (`on_call`), which is never emphasis. Not escaped ones.
// Spans are bounded, so a line of unpaired markers stays linear.
// A code span may hold spaces at its edges (`` on` call.md` `` shows `on call.md`);
// CommonMark strips one from each end when both have one.
// Each marker run is matched whole (no marker before or after it), so a long run isn't
// retried at every shorter length: a line of 64 KB of backticks took 1.7 s that way.
const PAIRED = /(?<![\\`])(`+)(?!`)([^`\n]{1,256}?)(?<!`)\1(?!`)|(?<![\\*])(\*+)(?![*\s])([^\n]{0,256}?\S)\3(?!\*)|(?<![\\~])(~+)(?![~\s])([^\n]{0,256}?\S)\5(?!~)|(?<![\\\p{L}\p{N}_])(_+)(?![_\s])([^\n]{0,256}?\S)\7(?![\p{L}\p{N}_])|(?<!\\)\[([^[\]\n]{0,256})\]/gu;
const codeText = (c: string) => (/^ [\s\S]* $/.test(c) && /\S/.test(c) ? c.slice(1, -1) : c);
/** The text with paired markup gone, to a nesting of a few levels (`**_x_**`). */
function unmark(s: string): string {
  for (let i = 0; i < 4; i++) {
    const next = s.replace(PAIRED, (_m, _a, code?: string, _c?: string, star?: string, _e?: string, tilde?: string, _g?: string, under?: string, link?: string) =>
      code !== undefined ? codeText(code) : (star ?? tilde ?? under ?? link ?? ""),
    );
    if (next === s) break;
    s = next;
  }
  return s;
}
// Syntax that renders as nothing: inline tags, comments (`team/<!--x-->secret.md` shows
// `team/secret.md`), processing instructions and declarations, on one line; a link's
// `](destination "title")` or `][label]`, and an image's `!` (`[team/sec](x)ret.md`).
// Invisible format characters too: a soft hyphen or a zero-width space inside a path.
const INVISIBLE = /\p{Cf}/gu;
// What renders as nothing, read left to right as CommonMark reads it, so the leftmost
// wins: a `<!--` inside a tag's quoted value is part of the tag, and a `<![CDATA[` inside a
// comment part of the comment. First the openers of comments, processing instructions,
// CDATA and declarations (`unshown` finds where each ends); then a tag, whose quoted value
// may hold `<` or `>` (`<span title="a<b">`), and any other `<…>` that starts like one. Each
// attribute starts after whitespace with a name character, so the attribute list can't
// backtrack against the trailing space.
const UNSHOWN = /<!--|<\?|<!\[CDATA\[|<![A-Za-z]|<[A-Za-z][A-Za-z0-9-]*(?:\s+[A-Za-z_:][A-Za-z0-9_.:-]*(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'=<>`]+))?)*\s*\/?>|<\/?[A-Za-z][^<>]*>|\]\((?:<[^<>\n]*>|[^()\s]*(?:\([^()\s]*\)[^()\s]*)*)(?:\s+(?:"[^"\n]*"|'[^'\n]*'|\([^()\n]*\)))?\s*\)|\]\[[^\]\n]*\]|!(?=\[)/g;
/**
 * `fold`, as rendered text: paired markup gone first (page paths are read the same way),
 * so a run of non-ASCII characters split by markup is one run.
 */
const foldRendered = (s: string) => fold(unmark(s.replace(INVISIBLE, "")));
/**
 * The marks that can stand inside a word and not show, gone, paired or not. `unmark` pairs them
 * within a bound, one kind at a time; a renderer pairs them however far apart and however they
 * cross, and takes only part of a run (`___ke~~ys~~/…/x__` shows `_keys/…/x`: merge gate, PR 210).
 * And an agent is sent the markdown, and reads past any mark. So a path is read with none too.
 */
const MARKS = "~*_`[]";
const anyOf = (marks: string) => `[${marks.replace(/[[\]]/g, "\\$&")}]`;
const without = (marks: string) => {
  const each = new RegExp(String.raw`\\?${anyOf(marks)}`, "g");
  return (s: string) => s.replace(each, "");
};
const unmarked = without(MARKS);
/** But each `_`, which is a name's own wherever it can't be a mark (`looseLines`): `on_call.md` is no `oncall.md`. */
const MARKS_BUT_UNDERSCORE = "~*`[]";
/** A page's name with no `marks`: a folder named only with them (`_/x.md`) leaves no empty segment. */
const foldWithout = (marks: string) => {
  const each = new RegExp(anyOf(marks), "g");
  return (s: string) => fold(s.replace(INVISIBLE, "").replace(each, "")).replace(/\/{2,}/g, "/").replace(/^\//, "");
};

/** A line as it shows: what renders as nothing gone (`untagged`), then paired markup. */
const unshown = (line: string, shortest = false, breaks = false) => unmark(untagged(line, shortest, breaks));

// A line break written as HTML, which GitHub and the page view draw (a browser reads a `</br>` as one).
const BREAK_TAG = /<\/?br(?=[\s/>])/i;
// Stands where one stood, until `drawn` breaks the line there. (A page's own NUL, which CommonMark shows as another
// character, is read as a break too, beside the readings that keep it.)
const BREAK = "\0";
/** An address is read over as many lines as this, drawn by breaks, with other words above and below it. */
const DRAWN_OVER = 4;
/**
 * A line as its breaks draw it: each run of up to `DRAWN_OVER` of the lines it's drawn over, joined, as an
 * address broken to fit a table's cell reads, and a space between runs (`a<br>security/<br>x.md<br>b` holds
 * `security/x.md`). Each line alone comes last, so the text's next line follows the last of them, and
 * the longest run first, so the one before runs on into the first. Beside the reading where every break is dropped.
 */
function drawn(line: string): string {
  if (!line.includes(BREAK)) return line;
  const lines = line.split(BREAK);
  const runs: string[] = [];
  for (let n = Math.min(DRAWN_OVER, lines.length); n > 0; n--) for (let i = 0; i + n <= lines.length; i++) runs.push(lines.slice(i, i + n).join(""));
  return runs.join(" ");
}

/**
 * A line with what renders as nothing gone (a link's tail leaves its `]`, so the
 * text pairs), its marks as written. A comment, processing instruction, CDATA section or
 * declaration goes however long it is (merge gate, PR 13: one over a bound of 999 was
 * kept, and its spaces cut the path in two), and only where CommonMark reads one: one with
 * no end is text. Where it ends: CommonMark's end, or with `shortest`, a browser's, which
 * can be sooner (a comment at `--!>`, a processing instruction or CDATA, bogus comments in
 * HTML, at its first `>`), so the rest shows. Linear: each end is found by `indexOf`, and
 * reused while the scan hasn't passed it. With `breaks`, a line break's tag leaves a `BREAK` (`drawn`).
 */
function untagged(line: string, shortest: boolean, breaks = false): string {
  const l = line.replace(INVISIBLE, "");
  const found = new Map<string, [number, number]>();
  const find = (needle: string, from: number): number => {
    const seen = found.get(needle);
    if (seen && from >= seen[0] && (seen[1] < 0 || from <= seen[1])) return seen[1];
    const at = l.indexOf(needle, from);
    found.set(needle, [from, at]);
    return at;
  };
  let out = "";
  let at = 0;
  UNSHOWN.lastIndex = 0;
  for (let m; (m = UNSHOWN.exec(l)); ) {
    const i = m.index;
    let end = i + m[0].length;
    if (m[0].startsWith("<!") || m[0] === "<?") {
      end = spanEnd(m[0], i, find, shortest);
      if (end < 0) {
        UNSHOWN.lastIndex = i + 1; // CommonMark reads it as text
        continue;
      }
      UNSHOWN.lastIndex = end;
    }
    out += l.slice(at, i) + (m[0].startsWith("]") ? "]" : breaks && m[0].search(BREAK_TAG) === 0 ? BREAK : "");
    at = end;
  }
  return out + l.slice(at);
}

/** Where the span `open` starts at `i` ends (see `unshown`), or -1 if it has no end. */
function spanEnd(open: string, i: number, find: (needle: string, from: number) => number, shortest: boolean): number {
  // `<!-->` and `<!--->` are whole comments, so `-->` is looked for from the opener's `--`.
  const [close, from] = open === "<!--" ? ["-->", i + 2] : open === "<?" ? ["?>", i + 2] : open === "<![CDATA[" ? ["]]>", i + 9] : [">", i + 2];
  const j = find(close, from);
  if (j < 0 || !shortest || close === ">") return j < 0 ? -1 : j + close.length;
  if (open !== "<!--") return find(">", i + 2) + 1;
  const k = find("--!>", i + 4);
  return k >= 0 && k < j ? k + 4 : j + 3;
}

/** Could a browser end a span sooner than CommonMark does in `text`? Then the sweep reads both. */
const SHORTER = /<\?|<!\[CDATA\[|--!>/;

/**
 * `fold(s, false)`, with what each SUB in it stands for, at its offset (`View.wide`); built as
 * `foldWide` builds the text.
 */
function foldWithWide(s: string): { text: string; wide: (string | undefined)[] } {
  if (/^[\x00-\x7f]*$/.test(s)) return { text: s, wide: [] };
  const out: string[] = [];
  const wide: (string | undefined)[] = [];
  for (const ch of s.normalize("NFC")) {
    const last = out.length - 1;
    if (ch <= "\x7f") out.push(ch);
    else if (last >= 0 && out[last] === SUB) wide[last] = (wide[last] ?? "") + ch;
    else if (MARK.test(ch) && last >= 0 && BASE.test(out[last]!)) {
      wide[last] = out[last]! + ch;
      out[last] = SUB;
    } else {
      wide[out.length] = ch;
      out.push(SUB);
    }
  }
  return { text: out.join(""), wide };
}

function fold(s: string, lower = true): string {
  if (/^[\x00-\x7f]*$/.test(s)) return lower ? s.toLowerCase() : s; // most lines: nothing else to do
  const out: string[] = [];
  for (const ch of s.normalize("NFC")) {
    if (ch <= "\x7f") out.push(lower ? ch.toLowerCase() : ch);
    else foldWide(out, ch);
  }
  return out.join("");
}

/**
 * HTML's named character references that hold an ASCII character: all 49 of them. Every
 * other name stands for non-ASCII characters only. test/references.test.ts checks this
 * table against the `entities` package.
 */
export const ASCII_REFERENCES: Readonly<Record<string, string>> = {
  amp: "&", AMP: "&", apos: "'", ast: "*", midast: "*", bsol: "\\", colon: ":", comma: ",", commat: "@",
  DiacriticalGrave: "`", grave: "`", dollar: "$", equals: "=", excl: "!", fjlig: "fj", gt: ">", GT: ">",
  Hat: "^", lbrace: "{", lcub: "{", lbrack: "[", lsqb: "[", lowbar: "_", UnderBar: "_", lpar: "(",
  lt: "<", LT: "<", NewLine: "\n", num: "#", percnt: "%", period: ".", plus: "+", quest: "?",
  quot: '"', QUOT: '"', rbrace: "}", rcub: "}", rbrack: "]", rsqb: "]", rpar: ")", semi: ";",
  sol: "/", Tab: "\t", verbar: "|", vert: "|", VerticalLine: "|",
  bne: `=${SUB}`, nvgt: `>${SUB}`, nvlt: `<${SUB}`,
};

/**
 * HTML's named references to invisible format characters only (soft hyphen, zero-width
 * space and joiners, word joiner, bidi marks): all 17. The rendered view drops them.
 * test/references.test.ts checks this list against the `entities` package.
 */
export const INVISIBLE_REFERENCES: ReadonlySet<string> = new Set([
  "af", "ApplyFunction", "ic", "InvisibleComma", "InvisibleTimes", "it", "lrm", "NegativeMediumSpace", "NegativeThickSpace",
  "NegativeThinSpace", "NegativeVeryThinSpace", "NoBreak", "rlm", "shy", "ZeroWidthSpace", "zwj", "zwnj",
]);

/** A reference as HTML reads one in an attribute: numeric ones with or without `;`. */
const REFERENCE = /&(?:#(\d+);?|#[xX]([0-9a-fA-F]+);?|([A-Za-z][A-Za-z0-9]{0,31});)/y;
const PUNCT = /[!-/:-@[-`{-~]/;
const HEX = /^[0-9a-fA-F]$/;
// Quote and list markers before a line's content.
const CONTAINER = /^(?:[ \t]*(?:>|[-*+](?=[ \t]|$)|\d{1,9}[.)](?=[ \t]|$)))*[ \t]*/;
// Characters a path runs through. Anything else may come right before one starts.
const PATH_CHAR = /[A-Za-z0-9._~%/\-\u001a]/;
// The same as a table, for the loops: the views hold only ASCII and SUB.
const PATH_CODE = new Uint8Array(128);
for (let c = 0; c < 128; c++) PATH_CODE[c] = PATH_CHAR.test(String.fromCharCode(c)) ? 1 : 0;
/** Where a path may start after this character: anything a path can't hold, and SUB. */
const startsAfter = (D: string, k: number) => {
  const c = D.charCodeAt(k);
  return c === 0x1a || !PATH_CODE[c];
};
/** Whether `v` holds, as written, a character no URL holds, between `i` and `j`. */
const writtenDelimiter = (v: ScanView, i: number, j: number) => {
  for (let k = i; k < j; k++) if (v.raw(k) && " \t\n\r\f\v\"'<>[]`".includes(v.text[k]!)) return true;
  return false;
};
/** Whitespace as written (not decoded from something else): it ends a plain path. */
const writtenSpace = (v: ScanView, k: number) => {
  const c = v.text.charCodeAt(k);
  return (c === 32 || (c >= 9 && c <= 13)) && v.raw(k);
};

/**
 * Whether a `..` in a candidate cancels a segment holding a delimiter: whitespace or one
 * of the characters markdown and HTML put before a destination (a quote, `<`, `(`, `]`,
 * `=`, `:`, a backtick...). A start too early leaves such segments in front
 * (`"../../x.md`, or from a quote two lines up, `>see</a>text \`zz/../../x.md`), and
 * cancelling them would resolve the rest too deep. Such a start is read second
 * (`namesHidden`): only when no other start resolves to a page, since a directory may
 * hold a delimiter of its own (`(draft)/../../x.md`, `../scratch folder/../x.md`).
 */
const DELIMITER = /[\s"'<>()[\]{}=:`*|]/;
function cancelsJunk(token: string): boolean {
  const kept: boolean[] = []; // per segment kept so far: does it hold a delimiter?
  for (const seg of token.split("/")) {
    if (seg === "" || seg === ".") continue;
    if (seg === "..") {
      if (kept.pop()) return true;
      continue;
    }
    kept.push(DELIMITER.test(seg));
  }
  return false;
}

const REACH = 512;
const WORDS_BACK = 2;

/** The pages `who` can't see, as a sweep reads names. Built once per repo and audience. */
export interface PageNames {
  /** The knowledge root, without a trailing slash. */
  root: string;
  /** Skeleton of each repo path → whether it's hidden (hidden wins a collision). */
  paths: Map<string, boolean>;
  /** The same for each path under the knowledge root, when it has two segments or more. */
  under: Map<string, boolean>;
  /** Skeletons of hidden pages' file names, by length. */
  names: Map<number, Set<string>>;
  /** For each such file name, the hidden pages' repo paths. */
  spelled: Map<string, string[]>;
  /** For each such file name, the hidden pages' paths under the root (two segments or more). */
  spelledUnder: Map<string, string[]>;
  /** The most segments in a repo path: a longer tail can't name one. */
  depth: number;
  /** The knowledge repo's URL prefixes on GitHub (`github.com/acme/knowledge/`), if it's there. */
  repoUrls: string[];
  /** Each page's one route on a docs site (`pageRoute`) → whether it's hidden (hidden wins a shared route). */
  routes: Map<string, boolean>;
  /** Hidden pages' paths under the root without `.md`: a link by a file's stem (`sec/1.0-release`). */
  stems: Set<string>;
  /** For each loaded page's repo path, the directories its URL reads a relative link from. */
  urlDirs: Map<string, string[]>;
  /** `site_url`'s host (port included), path prefix (no trailing slash), host name, and where that name starts a token's URL. */
  site?: { host: string; prefix: string; name: string; at: RegExp };
  /** How a URL's path is read before `fold`, where these names have marks gone (`BareNames`): one into the repo, and one on the site. */
  strip?: (s: string) => string;
  read?: (s: string) => string;
  /** Whether a repo path, as written (not folded), is a file or directory in the repo. */
  exists: (repoPath: string) => boolean;
  /** The same, folded as rendered text (`foldRendered`), for the rendered view. */
  rendered?: PageNames;
  /** The same with no marks, for a path cut up by them: built when first read. */
  readonly unmarked?: BareNames;
  /** The same, each `_` kept, for where none can be a mark (`looseLines`). */
  readonly underscored?: BareNames;
}

/** Page names with marks gone, and how a text is read with the same ones gone. */
interface BareNames extends PageNames {
  marks: string;
  strip: (s: string) => string;
  fold: (path: string) => string;
  /** For the site's address and a URL on it: as `strip`, but for an IPv6 host's own brackets. */
  read: (s: string) => string;
}

export function pageNames(repo: Repo, hidden: (page: Page) => boolean): PageNames {
  const exists = existsIn(repo.root);
  const bare = (marks: string): BareNames => {
    const [strip, foldName] = [without(marks), foldWithout(marks)];
    // The site's own address can hold a mark too (`/~team/`), and the text's has none left.
    const read = siteOf(repo, strip) ? strip : without(marks.replace("[]", ""));
    const names = buildNames(repo, hidden, foldName, exists);
    return { ...names, marks, strip, fold: foldName, read, site: siteOf(repo, read), repoUrls: names.repoUrls.map(strip) };
  };
  let all: BareNames | undefined;
  let but: BareNames | undefined;
  return {
    ...buildNames(repo, hidden, fold, exists),
    rendered: buildNames(repo, hidden, foldRendered, exists),
    get unmarked() {
      return (all ??= bare(MARKS));
    },
    get underscored() {
      return (but ??= bare(MARKS_BUT_UNDERSCORE));
    },
  };
}

/** `exists` for a repo at `root`, memoized: false for a path that leaves it. */
function existsIn(root: string): (repoPath: string) => boolean {
  const seen = new Map<string, boolean>();
  return (repoPath) => {
    const p = posix.normalize(repoPath);
    if (p === ".." || p.startsWith("../") || p.startsWith("/")) return false;
    return memoized(seen, p, () => existsSync(join(root, p)));
  };
}

/** The route a page's frontmatter gives it, from its path under the root. */
const routeOf = (under: string, page: { slug?: string; id?: string }) => pageRoute(under, page.slug, page.id);

function buildNames(repo: Repo, hidden: (page: Page) => boolean, fold: (s: string) => string, exists: (repoPath: string) => boolean): PageNames {
  const root = fold(repo.config.knowledge_root.replace(/\/+$/, ""));
  const paths = new Map<string, boolean>();
  const under = new Map<string, boolean>();
  const names = new Map<number, Set<string>>();
  const spelled = new Map<string, string[]>();
  const spelledUnder = new Map<string, string[]>();
  const routes = new Map<string, boolean>();
  const stems = new Set<string>();
  const urlDirs = new Map<string, string[]>();
  let depth = 0;
  // Pages that didn't load count as hidden: their ACL can't be read.
  const all: [string, boolean, { slug?: string; id?: string }][] = [
    ...repo.pages.map((p): [string, boolean, Page] => [p.path, hidden(p), p]),
    ...repo.invalid.map((p): [string, boolean, { slug?: string; id?: string }] => [p.path, true, p]),
  ];
  const rawRoot = repo.config.knowledge_root.replace(/\/+$/, "");
  for (const [path, isHidden, page] of all) {
    const key = fold(path);
    if (path.startsWith(`${rawRoot}/`)) {
      // As a docs site serves it: its one route, and a relative link read from its URL,
      // with and without a trailing slash (a site may serve either).
      const route = fold(routeOf(path.slice(rawRoot.length + 1), page));
      routes.set(route, (routes.get(route) ?? false) || isHidden);
      if (isHidden) stems.add(fold(path.slice(rawRoot.length + 1).replace(/\.md$/, "")));
      urlDirs.set(key, [posix.dirname(route).replace(/^\.$/, ""), route]);
    }
    paths.set(key, (paths.get(key) ?? false) || isHidden);
    const rel = key.startsWith(`${root}/`) ? key.slice(root.length + 1) : key;
    if (rel.includes("/")) under.set(rel, (under.get(rel) ?? false) || isHidden);
    depth = Math.max(depth, key.split("/").length);
    if (!isHidden) continue;
    const name = posix.basename(key);
    if (!names.has(name.length)) names.set(name.length, new Set());
    names.get(name.length)!.add(name);
    if (!spelled.has(name)) spelled.set(name, []);
    spelled.get(name)!.push(key);
    if (!spelledUnder.has(name)) spelledUnder.set(name, []);
    if (rel !== key && rel.includes("/")) spelledUnder.get(name)!.push(rel);
  }
  return { root, paths, under, names, spelled, spelledUnder, depth, repoUrls: repoUrls(repo), routes, stems, urlDirs, site: siteOf(repo), exists };
}

/** `site_url`'s host (with any port) and its path prefix without a trailing slash, each read through `read`. */
function siteOf(repo: Repo, read = (s: string) => s): PageNames["site"] {
  const at = repo.config.site_url ? webParse(read(repo.config.site_url)) : undefined;
  // Where a host can start: not inside another (`www.docs.example.com`).
  // Every regex metacharacter escaped (code review, round 7: an IPv6 host's brackets).
  const name = at?.hostname.replace(/\.$/, "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return at && { host: hostOf(at), prefix: fold(read(decodedPath(at))).replace(/\/+$/, ""), name: at.hostname.replace(/\.$/, ""), at: new RegExp(`(?<![a-z0-9.-])${name}`, "gi") };
}

/**
 * The host a URL names, with its port unless it's the scheme's default (the URL parser drops
 * that), a trailing dot cut. Not the scheme: `http://` to the site's host shows the same
 * route, so it's the site too. But `www.` and another port are other services (review,
 * round 4), so they stay.
 */
const hostOf = (at: URL) => `${at.hostname.replace(/\.$/, "")}${at.port ? `:${at.port}` : ""}`;

/**
 * The route a URL names on the docs site (`site_url`), as `/route` (folded); undefined for a
 * URL elsewhere. The prefix matches at a segment boundary: `/docs` isn't `/docs-archive`.
 */
function siteRouteOf(url: string, names: PageNames): string | undefined {
  if (!names.site) return undefined;
  const at = webParse(url);
  if (!at || hostOf(at) !== names.site.host) return undefined;
  const path = fold(names.read ? names.read(decodedPath(at)) : decodedPath(at));
  const p = names.site.prefix;
  if (path !== p && !path.startsWith(`${p}/`)) return undefined;
  return path.slice(p.length) || "/";
}

/**
 * Whether URLs that may be one link (a URL read several ways: whole, its trailing
 * punctuation cut, cut at a parenthesis) name a hidden page on the docs site, or a route
 * there that names nothing: readings combine as `routeVerdict`'s do.
 */
function siteUrlHides(urls: string[], names: PageNames, failClosed = true): boolean {
  const routes = urls.map((u) => siteRouteOf(u, names)).filter((r): r is string => r !== undefined);
  if (!routes.length) return false;
  // The prefix says where the site is, so no `docs/` reading: a route as it stands.
  const verdict = routeVerdict(routes.map(clean), names);
  return verdict ?? (failClosed && routes.some(routeShaped));
}

/** A path clamped at the root (`..` past it stays there, as a browser reads it), without its outer slashes. */
const clean = (p: string) => posix.normalize(`/${p}`).replace(/^\/+|\/+$/g, "");

/**
 * Where a docs site serves a link written on page `from` (folded): a root-relative one as its
 * route, with and without a leading `docs/`; a relative one from the page's URL (`urlDirs`).
 */
function routeReadings(path: string, from: string, names: PageNames): string[] {
  // Each resolved, then any `%2F` left decoded (`slashes`), then read.
  if (path.startsWith("/")) {
    const r = clean(slashes(clean(path)));
    return r === "docs" || r.startsWith("docs/") ? [r, clean(r.slice("docs".length))] : [r];
  }
  return (names.urlDirs.get(from) ?? []).map((d) => clean(slashes(clean(posix.join(d, path)))));
}

/**
 * What route readings name. A hidden page's route by any reading: true. Else a visible
 * page's by any: false, kept. Else a hidden page's file stem, by those readings or `more`
 * (the path in the repo, under the root): true. Else undefined: nothing.
 */
function routeVerdict(readings: string[], names: PageNames, more: string[] = []): boolean | undefined {
  let visible = false;
  for (const r of readings) {
    const hidden = names.routes.get(r);
    if (hidden) return true;
    if (hidden === false) visible = true;
  }
  if (visible) return false;
  return readings.some((r) => names.stems.has(r)) || more.some((r) => names.stems.has(r)) ? true : undefined;
}

/** A link a site serves as a page, not a file: no extension (a lone trailing `.` is none), or a trailing `/`. */
const routeShaped = (path: string) => path.endsWith("/") || posix.extname(path).length <= 1;

/** The knowledge repo's web and raw URL prefixes, when `github.repo` says where it is. */
function repoUrls(repo: Repo): string[] {
  const name = repo.config.github.repo?.toLowerCase();
  if (!name) return [];
  const api = repo.config.github.api_url;
  // The host name alone: a URL's port is read past (`hostAndPath`), so this one is too.
  const host = api ? new URL(api).hostname.toLowerCase() : "github.com";
  if (host === "github.com" || host === "api.github.com") return [`github.com/${name}/`, `raw.githubusercontent.com/${name}/`];
  return [`${host}/${name}/`, `${host}/raw/${name}/`]; // GitHub Enterprise Server
}

interface View {
  text: string;
  /** The same text before lower case, at the same offsets: for names that keep case. */
  cased: string;
  /** The source line of the character at an offset. */
  lineOf: (k: number) => number;
  /** Whether the character at an offset stands as written (not decoded from something else). */
  raw: (k: number) => boolean;
  /**
   * Where an ASCII character was decoded from percent-encoding, a `.` aside (a browser reads
   * `%2e` as a dot), ascending: part of its segment while a browser resolves `..`, a `/`, `?`,
   * `#` or space too.
   */
  opaque: readonly number[];
  /**
   * What the SUB at an offset stands for: its characters, decoded (`&aopf;` is `𝕒`, `%EF%BD%81` is
   * `ａ`), or as written where a reference stands for nothing (`&zzz;`), for a URL parser to read as
   * it reads them (in a host, `ａ` is `a`). None elsewhere.
   */
  wide: (k: number) => string | undefined;
}

/**
 * Decoded characters, each with its source line and whether it stands as written; and for a SUB,
 * the characters it stands for, decoded (`View.wide`).
 */
type Chars = { c: string[]; line: number[]; raw: boolean[]; wide: (string | undefined)[] };
const chars = (): Chars => ({ c: [], line: [], raw: [], wide: [] });
const put = (into: Chars, s: string, at: number, asWritten: boolean, wide?: string) => {
  for (const c of s) {
    into.c.push(c);
    into.line.push(at);
    into.raw.push(asWritten);
    into.wide.push(wide);
  }
};
/** A non-ASCII character (or an undecoded reference), as `fold` reads it, on line `at`. */
// Across lines too: the joined view reads a value broken mid-character as one.
const putWide = (into: Chars, ch: string, at: number) => {
  const last = into.c.length - 1;
  if (last >= 0 && into.c[last] === SUB) {
    // The run goes on.
    into.wide[last] = (into.wide[last] ?? "") + ch;
    return;
  }
  // Not a digit that ends a `%XX` still to decode (`%63` then U+034F is `c` then the mark, to a
  // browser, which decodes the `%63` first). (From `percentInto`, what's before may be decoded
  // already, a literal `%` before it: then the mark joins nothing, and the letter stays ASCII.)
  const encoding = last >= 2 && into.c[last - 2] === "%" && HEX.test(into.c[last - 1]!) && HEX.test(into.c[last]!);
  if (MARK.test(ch) && last >= 0 && BASE.test(into.c[last]!) && !encoding) {
    into.wide[last] = into.c[last]! + ch;
    into.c[last] = SUB;
    into.raw[last] = false;
  } else put(into, SUB, at, false, ch);
};
/** A decoded reference: ASCII as is, what isn't through `putWide`. */
// A `\` decoded from a reference (`&bsol;`, `&#92;`) is a `/` to a browser too.
const putDecoded = (into: Chars, s: string, at: number) => {
  for (const c of s) if (c > "\x7f") putWide(into, c, at); else put(into, c === "\\" ? "/" : c, at, false);
};

/**
 * Character references decoded, as HTML reads them, and with `escapes` backslash escapes
 * too, as CommonMark reads them outside raw HTML. Non-ASCII characters (and references to
 * them) become SUB. Any other `\` is a `/`, as a browser reads it in a relative URL: in
 * raw HTML, `..\..\x.md` is `../../x.md`, where CommonMark reads `\.` as an escaped `.`.
 */
function unescapeInto(l: string, at: number, into: Chars, escapes: boolean, rendered = false, legacy = false): void {
  for (let i = 0; i < l.length; ) {
    const c = l[i]!;
    if (c === "\\") {
      const next = l[i + 1];
      if (escapes && next !== undefined && PUNCT.test(next) && next !== "\\") {
        put(into, next, at, false);
        i += 2;
      } else {
        put(into, "/", at, false);
        i += escapes && next === "\\" ? 2 : 1;
      }
      continue;
    }
    if (c === "&") {
      REFERENCE.lastIndex = i;
      const m = REFERENCE.exec(l);
      if (m) {
        const code = m[1] !== undefined ? Number(m[1]) : m[2] !== undefined ? Number.parseInt(m[2], 16) : undefined;
        // Rendered, a reference to an invisible character shows nothing.
        if (rendered && (code === undefined ? INVISIBLE_REFERENCES.has(m[3]!) : code <= 0x10ffff && /^\p{Cf}$/u.test(String.fromCodePoint(code)))) {
          i = REFERENCE.lastIndex;
          continue;
        }
        if (code === undefined) {
          const ascii = ASCII_REFERENCES[m[3]!];
          // (Its characters that aren't ASCII as they are, which the table writes as SUB: `&bne;`.)
          if (ascii !== undefined) putDecoded(into, ascii.includes(SUB) ? decodeHTMLStrict(m[0]) : ascii, at);
          // What it stands for, or itself as written where it stands for nothing.
          else for (const ch of decodeHTMLStrict(m[0])) putWide(into, ch, at);
        }
        else if (code > 0 && code < 0x80) putDecoded(into, String.fromCharCode(code), at);
        else putWide(into, code <= 0x10ffff ? String.fromCodePoint(code) : "\ufffd", at);
        i = REFERENCE.lastIndex;
        continue;
      }
      // With `legacy`, one of HTML's legacy names, which raw HTML's text reads without a `;` too
      // (`&ordf` is `ª`, which a URL parser reads as `a` in a host), where it stands for a character
      // that isn't ASCII. Not otherwise: markdown reads none without its `;`, nor does an attribute
      // before a letter or `=` (`Rules&regulations` is a name as written).
      const name = legacy ? legacyAt(l, i) : undefined;
      if (name) {
        if (!(rendered && /^\p{Cf}$/u.test(name.ch))) putWide(into, name.ch, at);
        i += name.length;
        continue;
      }
    }
    if (c > "\x7f") {
      const ch = String.fromCodePoint(l.codePointAt(i)!);
      putWide(into, ch, at);
      i += ch.length;
      continue;
    }
    put(into, c, at, true);
    i++;
  }
}

/**
 * The legacy name HTML reads at `i` without a `;` (the longest: `&notin` is `&not` then `in`), where
 * it stands for a character that isn't ASCII, and how long it is.
 */
function legacyAt(l: string, i: number): { ch: string; length: number } | undefined {
  if (!/[A-Za-z]/.test(l[i + 1] ?? "")) return undefined;
  // The longest legacy name is six letters.
  for (let n = Math.min(7, l.length - i); n >= 3; n--) {
    const t = l.slice(i, i + n);
    const d = decodeHTML(t);
    if (d !== t && [...d].length === 1 && d > "\x7f") return { ch: d, length: n };
  }
  return undefined;
}

/**
 * Whether `text` holds one of HTML's legacy names (`legacyAt`) where `unescapeInto` reads one: not
 * where it reads a reference with its `;` first (`&nbsp;`, which a converted page is full of).
 */
function holdsLegacy(text: string): boolean {
  for (const m of text.matchAll(/&[A-Za-z]/g)) {
    REFERENCE.lastIndex = m.index;
    if (!REFERENCE.test(text) && legacyAt(text, m.index)) return true;
  }
  return false;
}

/**
 * Percent-encoding, decoded after the references (`&#37;2F` is `%2F`, then `/`): all of
 * it, `%2F` included. A non-ASCII character's bytes become one SUB. With `dropBreaks`,
 * line breaks and tabs go, as URL parsing drops them from a value. `opaque` gets where each
 * ASCII character it decodes lands, a `.` aside (`View`).
 */
function percentInto(written: Chars, into: Chars, dropBreaks: boolean, opaque?: number[]): void {
  const keep = (c: string) => !dropBreaks || (c !== "\n" && c !== "\t" && c !== "\r");
  // A URL parser drops line breaks and tabs before it decodes: `%2`, a break, `E` is `.`.
  let from = written;
  if (dropBreaks && written.c.some((c) => !keep(c))) {
    from = chars();
    for (let k = 0; k < written.c.length; k++) if (keep(written.c[k]!)) put(from, written.c[k]!, written.line[k]!, written.raw[k]!, written.wide[k]);
  }
  for (let k = 0; k < from.c.length; ) {
    if (from.c[k] === "%" && HEX.test(from.c[k + 1] ?? "") && HEX.test(from.c[k + 2] ?? "")) {
      const byte = Number.parseInt(from.c[k + 1]! + from.c[k + 2]!, 16);
      const at = from.line[k]!;
      k += 3;
      if (byte < 0x80) {
        const c = byte === 0x5c ? "/" : String.fromCharCode(byte);
        if (keep(c)) {
          if (c !== ".") opaque?.push(into.c.length);
          put(into, c, at, false);
        }
        continue;
      }
      // A UTF-8 sequence: its lead byte and the continuation bytes after it, as one
      // character (a stray continuation byte stands alone, as an invalid one).
      const bytes = [byte];
      while (byte >= 0xc0 && bytes.length < 4 && from.c[k] === "%" && /^[89ab]$/i.test(from.c[k + 1] ?? "") && HEX.test(from.c[k + 2] ?? "")) {
        bytes.push(Number.parseInt(from.c[k + 1]! + from.c[k + 2]!, 16));
        k += 3;
      }
      const n = into.c.length;
      putWide(into, [...Buffer.from(bytes).toString("utf8")][0]!, at);
      // A mark that joined a letter or digit decoded before it: that one's a SUB now, which
      // `opaque` doesn't hold (`%63%CD%8F`).
      if (opaque && opaque[opaque.length - 1] === n - 1 && into.c[n - 1] === SUB) opaque.pop();
      continue;
    }
    if (keep(from.c[k]!)) put(into, from.c[k]!, from.line[k]!, from.raw[k]!, from.wide[k]);
    k++;
  }
}

/**
 * The text as a reader resolves it, with or without CommonMark's escapes, each line past
 * its container markers. As prose: a line break is a space (markdown renders a soft break
 * as one, so a path with spaces wrapped at one still reads whole). Or joined: line breaks
 * and tabs (written or decoded) are dropped, as URL parsing drops them from a value.
 */
function readerView(lines: string[], joined: boolean, escapes: boolean, rendered: Show | false = false, markers = false, legacy = false, read: ReadLines = new Map(), without = ""): View {
  const contents = lines.map((whole) => {
    const content = markers ? whole : whole.slice(CONTAINER.exec(whole)![0].length);
    return (rendered ? rendered(content) : content).normalize("NFC");
  });
  if (!joined) return viewOf(contents.map(lineReader({ escapes, rendered: !!rendered, legacy, without }, read)));
  const first = chars();
  contents.forEach((l, at) => unescapeInto(l, at, first, escapes, !!rendered, legacy));
  const out = chars();
  const opaque: number[] = [];
  percentInto(first, out, true, opaque);
  // Lower case only changes ASCII letters here: offsets stay put.
  const cased = out.c.join("");
  return { text: cased.toLowerCase(), cased, lineOf: (k) => out.line[k]!, raw: (k) => out.raw[k]!, opaque, wide: (k) => out.wide[k] };
}

/**
 * One line of a prose view, with the space it ends at: its characters, and what `View` says of each, by its place in
 * the line: a 1 where one was `decoded`, and what a SUB stands for (`wide`). Small, as a page may keep as many of a
 * line as it has readings.
 */
type LineView = { cased: string; decoded: Uint8Array; opaque: number[]; wide: Map<number, string> };
/** How the lines of a prose view are read, once they're as they show. `without`: the marks that go when all is decoded (`bareLine`). */
type LineReading = { escapes: boolean; rendered: boolean; legacy: boolean; without: string };
/** One text's readers of a line, by how each reads one (`lineReader`). */
type ReadLines = Map<string, (line: string) => LineView>;

/**
 * What reads a line for a prose view, each line once however many views show it so. A page is read in as many ways as
 * what it holds anywhere multiplies to (a `<br>`, a `<?`, a `\` before a mark, a `_`: over 40), and a line that holds
 * none of it says the same in each. Each by itself, as it ends at a space as written: no reference, percent-encoding
 * or run of characters that aren't ASCII goes on past one.
 */
function lineReader(how: LineReading, read: ReadLines): (line: string) => LineView {
  const { escapes, rendered, legacy, without } = how;
  const plainly = escapes && !rendered && !legacy;
  return memoized(read, `${escapes} ${rendered} ${legacy} ${without}`, () =>
    eachOnce((line) => {
      if (without) return bareLine(lineReader({ ...how, without: "" }, read)(line), without);
      // How it's read matters only to a `\` or a `&` (`unescapeInto`).
      if (!plainly && !/[\\&]/.test(line)) return lineReader({ escapes: true, rendered: false, legacy: false, without }, read)(line);
      const first = chars();
      unescapeInto(line, 0, first, escapes, rendered, legacy);
      put(first, " ", 0, true);
      const out = chars();
      const opaque: number[] = [];
      percentInto(first, out, false, opaque);
      const decoded = new Uint8Array(out.c.length);
      const wide = new Map<number, string>();
      for (let k = 0; k < out.c.length; k++) {
        if (!out.raw[k]) decoded[k] = 1;
        if (out.wide[k] !== undefined) wide.set(k, out.wide[k]!);
      }
      return { cased: out.c.join(""), decoded, opaque, wide };
    }),
  );
}

/** A line with the `marks` decoded into it gone, and the characters a mark split one SUB again: for `scan` alone, which reads no `opaque` or `wide`. */
function bareLine(l: LineView, marks: string): LineView {
  const at: number[] = [];
  for (let k = 0; k < l.cased.length; k++) {
    const c = l.cased[k]!;
    if (marks.includes(c) || (c === SUB && at.length && l.cased[at[at.length - 1]!] === SUB)) continue;
    at.push(k);
  }
  return { cased: at.map((k) => l.cased[k]).join(""), decoded: new Uint8Array(at.map((k) => l.decoded[k]!)), opaque: [], wide: new Map() };
}

/** The view its lines make, one after another. */
function viewOf(lines: LineView[]): View {
  const cased = lines.map((l) => l.cased).join("");
  const line = new Int32Array(cased.length);
  const decoded = new Uint8Array(cased.length);
  const start: number[] = [];
  const opaque: number[] = [];
  let at = 0;
  lines.forEach((l, i) => {
    start.push(at);
    line.fill(i, at, at + l.cased.length);
    decoded.set(l.decoded, at);
    for (const k of l.opaque) opaque.push(at + k);
    at += l.cased.length;
  });
  // Lower case only changes ASCII letters here: offsets stay put.
  return { text: cased.toLowerCase(), cased, lineOf: (k) => line[k]!, raw: (k) => decoded[k] === 0, opaque, wide: (k) => lines[line[k]!]?.wide.get(k - start[line[k]!]!) };
}

/**
 * The same view for a text with nothing to decode (no `&`, `%` or `\`):
 * the text as written, non-ASCII as SUB, built in one pass. Most pages are like this.
 */
function plainView(lines: string[], joined: boolean, rendered: Show | false = false, markers = false): View {
  const folded = lines
    .map((l) => (markers ? l : l.slice(CONTAINER.exec(l)![0].length)))
    .map((l) => foldWithWide(rendered ? rendered(l) : joined ? l.replace(/[\t\r]/g, "") : l));
  let parts = folded.map((f) => f.text);
  const wides = folded.map((f) => f.wide);
  if (joined) {
    // A run of non-ASCII characters broken across lines is one run once they're joined.
    let lastSub = false;
    let lastWide: { at: number; of: (string | undefined)[] } | undefined;
    parts = parts.map((p, i) => {
      let q = p;
      if (lastSub && p.startsWith(SUB)) {
        q = p.slice(1);
        const [first] = wides[i]!.splice(0, 1);
        if (lastWide) lastWide.of[lastWide.at] = (lastWide.of[lastWide.at] ?? "") + (first ?? "");
      }
      if (q.length) {
        lastSub = q.endsWith(SUB);
        lastWide = { at: q.length - 1, of: wides[i]! };
      }
      return q;
    });
  }
  const starts: number[] = [];
  let at = 0;
  for (const p of parts) {
    starts.push(at);
    at += p.length + (joined ? 0 : 1);
  }
  const lineOf = (k: number) => {
    let lo = 0;
    let hi = starts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (starts[mid]! <= k) lo = mid;
      else hi = mid - 1;
    }
    return lo;
  };
  // Lower case only changes ASCII letters here: offsets stay put.
  const cased = parts.join(joined ? "" : " ");
  // (Looked up by line, only where a reader asks: most views are never asked.)
  return { text: cased.toLowerCase(), cased, lineOf, raw: () => true, opaque: [], wide: (k) => wides[lineOf(k)]![k - starts[lineOf(k)]!] };
}

/** What `scan` reads of a view. */
type ScanView = Pick<View, "text" | "lineOf" | "raw">;

// Anything a reader might decode. Any `&` or `%`, not only a whole reference or `%XX`:
// joining lines can complete one (`index%2` then `emd` on the next line).
const ENCODED = /[&%\\]/;

/**
 * A link destination as the URL it becomes: references (and, in markdown, escapes)
 * decoded, query and fragment cut, then percent-decoded (non-ASCII as SUB).
 */
function readDestination(dest: string, html: boolean): string {
  const first = chars();
  unescapeInto(dest.normalize("NFC"), 0, first, !html);
  const cut = first.c.findIndex((c) => c === "?" || c === "#");
  if (cut >= 0) for (const a of [first.c, first.line, first.raw]) a.length = cut;
  const out = chars();
  percentInto(first, out, true);
  return out.c.join("").toLowerCase().trim();
}

/**
 * Whether a link destination, as written on page `from`, leads to a hidden page: one
 * that resolves to it, or a URL that ends with its path. A path under the knowledge root
 * that is no loaded page fails closed: a page that didn't load has no trustworthy ACL.
 * `html` for an attribute in raw HTML, where backslash escapes don't apply. `links`, the
 * text's CommonMark links (`linkPaths`): a route naming nothing fails closed only where it's
 * one of them (or an attribute's), not where only the liberal reading finds it (`[^1]: The
 * note`, `[term]: word`); a hidden page's route hides it wherever it stands.
 */
export function destinationHides(dest: string, from: string, names: PageNames, html = false, links?: ReadonlySet<string>): boolean {
  let d = dest.trim();
  if (!html && d.startsWith("<") && d.endsWith(">")) d = d.slice(1, -1);
  const path = readDestination(d, html);
  if (!path) return false;
  const fromKey = fold(from);
  // Where a browser goes, too: in markdown, CommonMark's reading (`x&#46md` is no reference
  // without its `;`, so its `#` starts a fragment and the link is to `x&`); in an attribute,
  // HTML's (`&#` then a line break is no reference either). The liberal reading (`x.md`)
  // still hides wherever it names a hidden page; a route naming nothing fails closed only by
  // the browser's reading of a link CommonMark parses (`links`), or of an attribute. And
  // only for routes: a `.md` the browser's reading finds no page (`..\x.md`, whose `\` a
  // renderer writes as `%5C`) is the liberal reading's to judge, as before.
  // (A markdown destination's `\` reaches the href as `%5C`, which a browser keeps.)
  const cm = commonmarkPath(html ? decodeText(d, false).replace(/\\/g, "/") : decodeText(d, true, true).replace(/\\/g, "%5C"));
  // Another reading where it differs (`/%2Fgithub.com/x` is a path, kept so: the liberal
  // reading's `//github.com/x` is a URL).
  const other = cm.folded && cm.folded !== path ? cm : undefined;
  const confirmed = (p: string) => html || !links || isLink(links, p);
  const byCommonMark = () =>
    !!other && (other.url ? urlHides(other.cased, fromKey, names, false, confirmed(other.folded)) : readingHides(other.folded, fromKey, names, confirmed(other.folded) ? repoPathOf(other.cased, from) : undefined, false));
  // `%2F` as written: a hidden page that way hides it; naming nothing doesn't.
  if (isUrlPath(path)) return urlHides(decodeText(d, !html), fromKey, names, html, confirmed(cm.folded), path) || byCommonMark();
  return readingHides(path, fromKey, names, !other && confirmed(path) ? writtenPath(d, html, from) : undefined) || byCommonMark();
}

const isUrlPath = (p: string) => /^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(p);

/**
 * Whether a repo path (folded) is in the attachments of a page the caller can't see, or of one
 * that didn't load: `<dir>/<stem>.assets/…` belongs to `<dir>/<stem>.md`, so a link into it
 * names that page as a link to it does. Any enclosing `.assets` counts.
 */
function inHiddenAssets(path: string, names: PageNames): boolean {
  const segments = path.split("/");
  for (let i = 0; i < segments.length - 1; i++) {
    const stem = segments[i]!.endsWith(".assets") ? segments[i]!.slice(0, -".assets".length) : "";
    if (stem && names.paths.get([...segments.slice(0, i), `${stem}.md`].join("/")) === true) return true;
  }
  return false;
}

/**
 * Whether a URL (decoded) names a hidden page: on the docs site, by its path's tail, or one
 * into the repo naming no page. `link` if it's a link (`destinationHides`'s `links`): then a
 * route on the docs site naming nothing fails closed too.
 */
function urlHides(url: string, fromKey: string, names: PageNames, html: boolean, link: boolean, path = readDestination(url, true)): boolean {
  return siteUrlHides([url], names, link) || namesHidden([path], fromKey, names) || namesNoPage(url, names, !html);
}

/**
 * Whether one reading of a destination (folded, not a URL) hides a page. `failClosed`, the
 * reading as written in the repo when it may fail closed: then a route naming nothing does,
 * unless it's a file or directory in the repo outside the knowledge root (`/src`), a link
 * to that, which hides no page. `liberal` for the liberal reading, which alone reads a `.md`
 * under the root that is no page, and a hidden page's path at the end of another, as hiding.
 */
function readingHides(path: string, fromKey: string, names: PageNames, failClosed?: string, liberal = true): boolean {
  // Resolved first, then any `%2F` left decoded (`commonmarkPath`).
  const resolved = slashes(path.startsWith("/") ? posix.normalize(path.slice(1)) : posix.normalize(posix.join(posix.dirname(fromKey), path)));
  const known = names.paths.get(resolved);
  if (known !== undefined) return known;
  const underRoot = resolved === names.root || resolved.startsWith(`${names.root}/`);
  if (underRoot && inHiddenAssets(resolved, names)) return true;
  if (liberal && underRoot && resolved.endsWith(".md")) return true;
  // As a docs site serves it (the owner's decision, 2026-11-13): a hidden page's route, or
  // its file's stem, hides it; a visible page's route keeps it.
  const route = routeVerdict(routeReadings(path, fromKey, names), names, underRoot ? [resolved.slice(names.root.length + 1)] : []);
  if (route || (liberal && namesHidden([path], fromKey, names))) return true;
  if (route === false || failClosed === undefined) return false;
  return routeShaped(slashes(path)) && (underRoot || !names.exists(slashes(failClosed)));
}

/**
 * A destination CommonMark has decoded (its references and escapes) as a path: cut at its
 * query or fragment, then percent-decoded. `folded` as the sweep compares paths, `cased` as
 * written in the repo. `url` if it's a URL, told before decoding, as a browser tells it:
 * `/%2Fgithub.com/x` is a path, not `//github.com/x`.
 */
function commonmarkPath(dest: string): { folded: string; cased: string; url: boolean } {
  const raw = dest.replace(/[\t\n\r]/g, "").trim();
  const url = isUrlPath(raw);
  // A browser resolves `..` before it decodes: `%2F` is no separator then (`zz%2F..` is one
  // segment, and `..` climbs out of it only), so it stays as written until the path is
  // resolved (`readingHides`); `%2e` is a dot to WHATWG URL, so it's decoded.
  const cased = (url ? raw : raw.split(/[?#]/)[0]!.split(/%2f/i).map(percentDecoded).join("%2F")).normalize("NFC").trim();
  return { folded: fold(cased).trim(), cased, url };
}

/**
 * A path a browser resolved with `%2F` kept, as a server reads it: decoded, then its dot
 * segments resolved again (`a/..%2Fb` is `b`). Unchanged where it holds no `%2F`.
 */
const slashes = (p: string) => (/%2f/i.test(p) ? posix.normalize(p.replace(/%2f/gi, "/")) : p);

export const percentDecoded = (s: string) =>
  s.replace(/(?:%[0-9a-f]{2})+/gi, (seq) => {
    try {
      return decodeURIComponent(seq);
    } catch {
      return seq;
    }
  });

/** The paths of `text`'s links and images, as commonmark.js parses them (`commonmarkPath`). */
export function linkPaths(text: string): Set<string> {
  const out = new Set<string>();
  if (!text.includes("]") && !text.includes("<")) return out; // a link has a `]`, an autolink a `<`
  for (const dest of pageLinks(text)) {
    const { folded } = commonmarkPath(dest);
    if (folded) out.add(folded).add(fold(percentDecoded(folded)));
  }
  return out;
}

/**
 * Whether `path`, as the text writes it (`commonmarkPath`), is one of `links`. A URL is compared decoded too: a link
 * writes it percent-encoded where the text may not be (`…/café`, `…/a<b`).
 */
const isLink = (links: ReadonlySet<string>, path: string) => links.has(path) || links.has(fold(percentDecoded(path)));

/** A destination as a repo path, with its case and characters as written (for `exists`). */
function writtenPath(d: string, html: boolean, from: string): string {
  let t = percentDecoded(decodeText(d, !html).replace(/[\t\n\r]/g, "").split(/[?#]/)[0]!);
  if (html) t = t.replace(/\\/g, "/"); // a browser reads `\` as `/` in raw HTML
  return repoPathOf(t.normalize("NFC").trim(), from);
}

const repoPathOf = (t: string, from: string) => (t.startsWith("/") ? posix.normalize(t.slice(1)) : posix.normalize(posix.join(posix.dirname(from), t)));

/**
 * The lines holding a link destination (of `destinations`) that `destinationHides` refuses,
 * read wherever a destination can stand, whatever surrounds it: after `](` (an inline link or
 * image, whatever its text), after `]:` (a definition in any container, its destination
 * on the next line or not), and in a tag's URL attributes, across lines. The name sweep
 * finds only pages that exist; this is how a path under the knowledge root that is no
 * page fails closed in every form, as it does in the common ones (merge gate, PR 13:
 * `[a [b] c](../security/not-loaded.md)` was kept).
 */
function destinationLines(text: string, ds: Destination[], from: string, names: PageNames, bases: string[] = [], links?: ReadonlySet<string>): Set<number> {
  const marked = new Set<number>();
  const spans: [number, number][] = [];
  let blocks: ReturnType<typeof leafBlocks> | undefined;
  for (const d of ds) {
    // As written, and as a browser resolves it against each `<base href>` (merge gate, PR
    // 13: `<base href="../security/">` then `<a href="x.md">` is the hidden page's link).
    const hides = d.holdsMany || (d.cut && names.names.size > 0) || destinationHides(d.dest, from, names, d.html, links) || bases.some((b) => {
      const r = againstBase(b, d.dest, d.html, from);
      return r !== undefined && destinationHides(r, from, names, true);
    });
    if (!hides) continue;
    spans.push([d.labelLine === undefined || d.labelLine === d.lines[0] ? d.lines[0] : textLine(d, (blocks ??= leafBlocks(text))), d.reach ?? d.lines[1]]);
  }
  // Merged first: an anchor's span may run to the text's end, so a run of them would mark
  // the same lines again and again.
  markMerged(spans, marked);
  return marked;
}

/**
 * The line a link's text starts on (`blocks`, `text`'s `leafBlocks`). Its label may start lines
 * above its destination (`[Secret\n[page]](…)`): from there, in a paragraph or heading (in
 * code, no link is), and where a code span, tag or destination could hold a bracket
 * (`linkTextStarts`), from the block's start.
 */
export function textLine(d: Destination, blocks: ReturnType<typeof leafBlocks>): number {
  if (d.labelLine === undefined || d.labelLine === d.lines[0]) return d.lines[0];
  const b = blocks.get(d.lines[0]);
  if (!b || (b.type !== "paragraph" && b.type !== "heading")) return d.lines[0];
  return d.labelLine === "block" ? b.span[0] : Math.max(d.labelLine, b.span[0]);
}

/** Each line of `spans` (inclusive line ranges) into `marked`, each line once however they overlap. */
export function markMerged(spans: [number, number][], marked: Set<number>): void {
  spans.sort((a, b) => a[0] - b[0]);
  for (let k = 0, done = -1; k < spans.length; k++) {
    for (let l = Math.max(spans[k]![0], done + 1); l <= spans[k]![1]; l++) marked.add(l);
    done = Math.max(done, spans[k]![1]);
  }
}

/**
 * `marked`, and the lines of each title after a destination on a marked line: whatever took
 * its link's lines (`destinationLines`, a sweep that read the URL another way, or
 * `withLabels`, another definition of its label gone), its title goes too. Left, a hidden
 * link's title (its tooltip) shows as text: `> [ref]: …`, then `>   'Rotation policy'`.
 */
function withTitles(ds: Destination[], marked: Set<number>): Set<number> {
  for (const d of ds) {
    if (d.title === undefined) continue;
    let taken = false;
    for (let l = d.lines[0]; l <= d.lines[1] && !taken; l++) taken = marked.has(l);
    if (taken) for (let l = d.lines[1] + 1; l <= d.title; l++) marked.add(l);
  }
  return marked;
}

/**
 * `marked`, and the lines that go with them: a reference to a definition on a marked line,
 * or to a label in `gone` (the first pass took its definition), and the title of a link on
 * one. Both sweeps end with it: the name sweep's (`namingLines`) and the mirror's.
 */
export function withLinked(text: string, marked: Set<number>, gone?: Set<string>, ds?: Destination[]): Set<number> {
  const labelled = withLabels(text, marked, gone);
  // Links' and definitions' alone: a tag's destination has no label or title.
  return labelled.size ? withTitles(ds ?? destinations(text, false), labelled) : labelled;
}

/** `marked`, and the lines holding a reference to a definition on a marked line: whatever took its line, it goes. */
function withLabels(text: string, marked: Set<number>, gone?: Set<string>): Set<number> {
  if ((!marked.size || !text.includes("]:")) && !gone?.size) return marked;
  // Any line it spans: its destination may stand on the line after its label.
  const spans = (d: Destination) => Array.from({ length: d.lines[1] - d.lines[0] + 1 }, (_, k) => d.lines[0] + k).some((l) => marked.has(l));
  const going = destinations(text, false).filter((d) => d.label !== undefined && spans(d));
  // A label goes when the definition CommonMark puts in effect for it goes (code review,
  // round 9): with the going lines replaced, as they will be, its definition changes or is
  // gone. Not for a `]:` inside a paragraph, which defines nothing, nor for a later
  // definition of a label in effect elsewhere. Where commonmark.js doesn't say, every one.
  let labels = going.map((d) => d.label!);
  if (labels.length) {
    const before = definitionsIn(text);
    const lines = new Set<number>();
    for (const d of going) for (let l = d.lines[0]; l <= d.lines[1]; l++) lines.add(l);
    const after = before && definitionsIn(replaceLines(text, lines, "[restricted page]"));
    if (before && after) {
      labels = labels.filter((label) => {
        const was = before.get(normalLabel(label));
        return was !== undefined && after.get(normalLabel(label)) !== was;
      });
    }
  }
  // Its references go, and those of the labels the first pass took the definitions of
  // (`gone`). Every other definition of the label goes with them (`labelLines`), so none
  // takes effect in a later pass.
  for (const l of labelLines(text, [...labels, ...(gone ?? [])])) marked.add(l);
  return marked;
}

/**
 * CommonMark's link definitions in `text`, the first for each label (keyed as `normalLabel`
 * keys a label) → its destination; undefined where commonmark.js doesn't say.
 */
export function definitionsIn(text: string): Map<string, string> | undefined {
  if (!text.includes("]:")) return new Map();
  const parser = new Parser();
  parser.parse(text);
  const refmap = (parser as unknown as { refmap?: Record<string, { destination?: string }> }).refmap;
  if (!refmap || typeof refmap !== "object") return undefined;
  return new Map(Object.entries(refmap).map(([label, d]) => [label, d.destination ?? ""]));
}

/**
 * The lines of `text` holding a reference to one of `labels` (definitions that go): left, a
 * reference shows its label as text, in whatever container (code review, round 1: `> [HSM]`
 * over `> [HSM]: …`), or before a `:` (`[ref]:` that can't start a definition is one).
 * Matched as CommonMark matches labels (case, runs of space, and space inside the brackets
 * aside), anywhere on a line.
 */
export function labelLines(text: string, labels: Iterable<string>): Set<number> {
  const marked = new Set<number>();
  const wanted = [...new Set([...labels].map(normalLabel).filter(Boolean))];
  if (!wanted.length || !text.includes("[")) return marked;
  const isWanted = new Set(wanted);
  // The candidates: each bracketed span holding a label (a label holds no unescaped bracket,
  // but may hold an escaped one: `[a\\]b]`), found on the text joined as a paragraph reads
  // it, so a label wrapped across lines is one, and placed back in the text as written.
  // Not one an odd run of backslashes escapes: it opens nothing (`\\[`, not `\\\\[`).
  const lines = text.split("\n");
  const lineStart: number[] = [];
  for (let o = 0, i = 0; i < lines.length; o += lines[i]!.length + 1, i++) lineStart.push(o);
  const { t, starts } = joins(lines)[0]!;
  const cut = (i: number) => lines[i]!.length - ((i + 1 < starts.length ? starts[i + 1]! : t.length) - starts[i]! - 1);
  // A full reference (`[text][label]`) is one reference from its text's `[`: its token goes
  // there, so the reference stays whole, and its lines run from its text to its label
  // (merge gate, PR 53, round 2: the text wrapped to the line before kept showing). Its
  // text may hold brackets of its own, balanced (round 3: `[HSM rotation [draft] details]`),
  // so each `]` is matched to its `[` as they nest, escapes aside: one pass. A label after a
  // `]` with no `[` to match (one a code span holds, say) gets no token, and its reference
  // takes its whole block.
  const opener = new Map<number, number>();
  const open: number[] = [];
  for (let i = 0; i < t.length; i++) {
    if (t[i] === "\\") i++;
    else if (t[i] === "[") open.push(i);
    else if (t[i] === "]" && open.length) opener.set(i, open.pop()!);
  }
  const closes = (i: number) => {
    let slashes = 0;
    while (t[i - slashes - 1] === "\\") slashes++;
    return t[i] === "]" && slashes % 2 === 0;
  };
  const candidates = new Map<number, [number, number]>();
  const definitions = new Set<number>(); // the candidates a `:` follows: a definition, or one's look
  // Its text holding a tag after which its `</a>` closes nothing (`unclosingIn`), it runs to the
  // end, as an inline link's does (`Destination.reach`): `[Tok6<object>][ref]`, then `Tok7` in
  // the next block, is its text.
  // An offset in `t`, as one in the text.
  const offset = (k: number) => {
    const a = lineAt(starts, k);
    return lineStart[a]! + cut(a) + (k - starts[a]!);
  };
  const reading = readingOf(text, offset);
  const holds = unclosingIn(t, reading);
  // Or elements its `</a>` can't reach past (`nestingIn`).
  const nests = nestingIn(t, reading);
  // And past an image whose alt text breaks out, as `destinations` reads one (`breakAt`): its
  // `</a>` there may stand in a value, and it runs on.
  const broken = renderedOnce(text).broken;
  const breakAt = breakoutIn(t, text);
  const last = lines.length - 1;
  for (const m of t.matchAll(/\[((?:[^[\]\\]|\\[^]){0,999})\]/g)) {
    if (!isWanted.has(normalLabel(m[1]!))) continue;
    const full = closes(m.index - 1);
    const from = full ? opener.get(m.index - 1) : m.index;
    if (from === undefined) continue;
    const a = lineAt(starts, from);
    const at = offset(from);
    let slashes = 0;
    while (text[at - slashes - 1] === "\\") slashes++;
    if (text[at] !== "[" || slashes % 2 !== 0) continue;
    // One a `:` follows, at a line's start past its container markers: a definition, or one's
    // look (mid-paragraph, `See [ref]: x` is a reference, and gets a token).
    let defines = false;
    if (t[m.index + m[0].length] === ":") {
      // A line starts after a lone `\r` too, as CommonMark reads it (fallback self-review): one
      // looked for back to the `\n` only, or each would scan the text before it.
      let line = text.slice(text.lastIndexOf("\n", at - 1) + 1, at);
      line = line.slice(line.lastIndexOf("\r") + 1);
      defines = CONTAINER.exec(line)![0].length === line.length;
    }
    // Its `</a>` goes at its text's `]`: a full reference's before its label. (A definition
    // renders no text: it gets none.)
    const end = full ? m.index : m.index + m[0].length;
    const reaches = !defines && (end > breakAt || holds(from, end) || nests(from, end));
    // A later label at the same `[` (`[ref][ref]`) ends later: its lines run further.
    candidates.set(at, [a, reaches ? last : lineAt(starts, m.index + m[0].length - 1)]);
    if (defines) definitions.add(at);
  }
  // Read once, whole, as CommonMark reads it (merge gate, PR 53: on its own a line loses a
  // code span opened on the line before): probe definitions for the labels, put first so
  // they win over any left in the text, and a token before each candidate, which changes
  // nothing CommonMark reads of a reference (letters and digits, before a `[`). Each link to
  // a probe (round 5: not an inline link whose text is the label) is the candidate whose
  // token stands right before it: its lines go. One with none (written some other way)
  // takes its whole block. A reference image is one (merge gate, PR 53), its token before
  // its `!`.
  // Absent from the text, short, and not one a page can be written to hold: a random 64-bit
  // nonce, as `linkSpans` takes (merge gate, PR 53, round 2: growing one a `q` at a time
  // until absent was quadratic). One scan, again only on a collision.
  const nonce = nonceFor(text);
  const order = [...candidates.keys()].sort((x, y) => x - y);
  // An image's token before its `!`: there it changes nothing CommonMark reads either.
  const tokenedAt = (where: (at: number) => boolean) => {
    let out = "";
    let from = 0;
    order.forEach((at, k) => {
      if (!where(at)) return;
      let slashes = 0;
      while (text[at - 2 - slashes] === "\\") slashes++;
      const p = text[at - 1] === "!" && slashes % 2 === 0 ? at - 1 : at; // not an escaped `!`, which makes no image
      out += `${text.slice(from, p)}${nonce}${k}x`;
      from = p;
    });
    return out + text.slice(from);
  };
  // A definition of a label (or what looks like one: a `:` after it) gets no token: its own
  // lines go, read or not, so no other definition of the label takes effect later.
  for (const at of definitions) for (let l = candidates.get(at)![0]; l <= candidates.get(at)![1]; l++) marked.add(l);
  const tokened = tokenedAt((at) => !definitions.has(at));
  const head = wanted.length + 1; // the probes' lines and a blank one
  const token = new RegExp(`${nonce}(\\d+)x$`);
  const probes = `${wanted.map((label, i) => `[${label}]: ${PROBE}${i}`).join("\n")}\n\n`;
  // The tokens must change nothing CommonMark reads (Codex, on a fuller fix of this sweep: one
  // before CDATA's own `[` broke `<![CDATA[`, and the code spans after it paired anew), and
  // the document read is the one checked. Where they do, the text is read without them: each
  // reference takes its whole block.
  const tokenedDoc = new Parser().parse(probes + tokened);
  const trusted = readsAsText(tokenedDoc, probes + text, nonce);
  const doc = trusted ? tokenedDoc : new Parser().parse(probes + text);
  const walker = doc.walker();
  let ours: ((line: number) => number) | undefined;
  let keptOpen: Set<Node> | undefined;
  for (let e = walker.next(); e; e = walker.next()) {
    const n = e.node;
    // An image too: one that got no token stays one (Codex, PR 54: `![HSM \`]\` …][ref]`),
    // and with no token before it, it takes its block.
    if (!e.entering || (n.type !== "link" && n.type !== "image") || !n.destination?.startsWith(PROBE)) continue;
    const k = trusted && n.prev?.type === "text" ? token.exec(n.prev.literal ?? "")?.[1] : undefined;
    const span = k === undefined ? undefined : candidates.get(order[Number(k)]!);
    if (span) {
      for (let l = span[0]; l <= span[1]; l++) marked.add(l);
      continue;
    }
    let b: Node | null = n;
    while (b && !b.sourcepos) b = b.parent;
    // CommonMark's lines, as the text's (a hunt with line endings mixed: past a lone `\r`,
    // they were another block's).
    ours ??= ourLines(text);
    // To the end where its text holds a tag after which its `</a>` may close nothing, as a placed
    // one does (`unclosingIn`, `nestingIn`): one of `KEEPS_A_OPEN`, a raw-text element's start, a
    // `<table>`, a cell or a caption, closed or not, or eight starts of special elements, which fails closed
    // (`[Tok6<object>][ref]`, its text unplaced).
    // (And past an image whose alt text breaks out, anywhere: its place unknown, it may follow one.)
    keptOpen ??= new Set([...linksHolding(doc, (literal) => (KEEPS_OPEN_IN.test(literal) || SCOPED_START.test(literal) ? 1 : 0)), ...linksHolding(doc, (literal) => literal.match(SPECIAL_START)?.length ?? 0, ADOPTION_STEPS)]);
    const to = keptOpen.has(n) || broken ? last : b?.sourcepos ? ours(b.sourcepos[1][0] - 1 - head) : 0;
    if (b?.sourcepos) for (let l = ours(Math.max(b.sourcepos[0][0] - 1 - head, 0)); l <= to; l++) marked.add(l);
  }
  return marked;
}

const PROBE = "https://label.invalid/";

/**
 * The links and images of `doc` whose text holds at least `least` of what `holds` counts in its
 * inline tags (their literals), nested in it or not: in an image's description too, which
 * commonmark.js writes raw into its `alt="…"`, where a `"` in an earlier tag ends the value and
 * the rest renders as tags (`![x<span title="a"><object>](…)` in a link holds a real
 * `<object>`). One walk: each passes what it holds to the one holding it as it ends (read link by
 * link, nested images were each read again, quadratic in their depth).
 */
function linksHolding(doc: Node, holds: (literal: string) => number, least = 1): Set<Node> {
  const out = new Set<Node>();
  const open: number[] = []; // for each link or image the walk is in, how many it holds
  const walker = doc.walker();
  for (let e = walker.next(); e; e = walker.next()) {
    const n = e.node;
    if (n.type === "link" || n.type === "image") {
      if (e.entering) open.push(0);
      else {
        const held = open.pop()!;
        if (held >= least) out.add(n);
        if (open.length) open[open.length - 1]! += held;
      }
    } else if (open.length && n.type === "html_inline") open[open.length - 1]! += holds(n.literal ?? "");
  }
  return out;
}

/**
 * For each line CommonMark reads in `text`, the line of `text` (split at `\n`) that holds it.
 * They differ only past a lone `\r`, which ends a line to CommonMark (and to a browser).
 */
function ourLines(text: string): (line: number) => number {
  if (!/\r(?!\n)/.test(text)) return (l) => l;
  const ours = [0];
  for (let i = 0, l = 0; i < text.length; i++) {
    if (text[i] === "\n") ours.push(++l);
    else if (text[i] === "\r" && text[i + 1] !== "\n") ours.push(l);
  }
  return (l) => ours[Math.min(l, ours.length - 1)]!;
}

/** Whether `doc`, `text` with tokens of `nonce` put in and parsed, reads as `text` does: rendered with the tokens taken out, the same. */
function readsAsText(doc: Node, text: string, nonce: string): boolean {
  const render = (d: Node) => new HtmlRenderer().render(d);
  return render(doc).replace(new RegExp(`${nonce}\\d+[a-z]`, "g"), "") === render(new Parser().parse(text));
}

/** A nonce absent from `text`: a random 64 bits (`labelLines`), read again only on a collision. */
export function nonceFor(text: string): string {
  let nonce: string;
  do nonce = `z${randomBytes(8).toString("hex")}q`;
  while (text.includes(nonce));
  return nonce;
}

/**
 * Which of `starts` (each a `[` the pass in place would replace a link from) it may replace
 * from, as CommonMark reads `text`: where a link or image starts there, or where no link
 * holds it (a link in code or raw HTML, which main replaced too). One a link holds isn't
 * that link's start: a code span, a tag or an escape before it holds the `[`, and the label
 * starts further back (`[Secret \`[\` x](…)` and `[Secret <span title="["> x](…)` kept
 * `[Secret`). With `labels`, probe definitions for them go first, so a reference to one whose
 * definition went reads as a link. Read with a token before each start, as `labelLines`
 * reads its candidates; where the tokens change what CommonMark renders, none is trusted.
 * With `ends` (each start's end), where a link starts there, only where it ends there too: a
 * link's text may hold an image that starts at the `[` taken for the link's (self-review:
 * ``[Secret ![`[` x](i.png) text](…)`` kept `[Secret`). A start no link holds and none starts
 * at goes in place as before, but not one of `linksOnly`: those only where a link starts there,
 * and holds no tag but one its `</a>` closes (`CLOSED_IN_A`).
 */
export function inPlaceAt(text: string, starts: number[], labels: Iterable<string> = [], ends?: Map<number, number>, linksOnly?: ReadonlySet<number>): Set<number> {
  const out = new Set<number>();
  const escaped = (q: number) => {
    let n = 0;
    while (text[q - 1 - n] === "\\") n++;
    return n % 2 === 1;
  };
  // An image's token before its `!`: between them, it reads as a link. An escaped `[`'s before
  // its `\`: after it, the `[` would read anew. (That one starts no link, so it goes in place
  // only where no link holds it.)
  const place = (at: number) => (escaped(at) || (text[at - 1] === "!" && !escaped(at - 1)) ? at - 1 : at);
  const order = [...new Set(starts)].sort((x, y) => x - y);
  if (!order.length) return out;
  const nonce = nonceFor(text);
  // Each start's token (`x`), and each end's (`y`), ends before starts at one offset.
  const marks: [number, number, string][] = order.map((at, k) => [place(at), 1, `${nonce}${k}x`]);
  if (ends) order.forEach((at, k) => ends.has(at) && marks.push([ends.get(at)!, 0, `${nonce}${k}y`]));
  marks.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  let tokened = "";
  let from = 0;
  for (const [at, , mark] of marks) {
    tokened += `${text.slice(from, at)}${mark}`;
    from = at;
  }
  tokened += text.slice(from);
  const probes = [...labels].map((label, i) => `[${label}]: ${PROBE}${i}\n`).join("");
  const head = probes && `${probes}\n`;
  const doc = new Parser().parse(head + tokened);
  const render = (d: Node) => new HtmlRenderer().render(d);
  if (render(doc).replace(new RegExp(`${nonce}\\d+[xy]`, "g"), "") !== render(new Parser().parse(head + text))) return out;
  const token = new RegExp(`${nonce}(\\d+)x$`);
  const any = new RegExp(`${nonce}(\\d+)x`, "g");
  // The links or images that hold the node the walker is at, each its start's, if one of `starts`.
  const holding: (number | undefined)[] = [];
  // Those of `linksOnly` whose link holds a tag that a browser's `</a>` doesn't close.
  const open = new Set<number>();
  const walker = doc.walker();
  for (let e = walker.next(); e; e = walker.next()) {
    const n = e.node;
    if (n.type === "link" || n.type === "image") {
      if (!e.entering) {
        holding.pop();
        continue;
      }
      const k = n.prev?.type === "text" ? token.exec(n.prev.literal ?? "")?.[1] : undefined;
      const at = k === undefined ? undefined : order[Number(k)]!;
      const whole = !ends?.has(at!) || (n.next?.type === "text" && (n.next.literal ?? "").startsWith(`${nonce}${k}y`));
      if (at !== undefined && whole) out.add(at);
      holding.push(at);
    } else if (e.entering && n.type === "html_inline" && holding.length) {
      if (!closedInA(n.literal ?? "")) for (const at of holding) if (at !== undefined && linksOnly?.has(at)) open.add(at);
    } else if (e.entering && n.literal && !holding.length)
      for (const m of n.literal.matchAll(any)) {
        // One a link starts at is that link's to decide (`whole`), not this text's.
        const starts = m.index + m[0].length === n.literal.length && (n.next?.type === "link" || n.next?.type === "image");
        if (!(ends && starts) && !linksOnly?.has(order[Number(m[1])]!)) out.add(order[Number(m[1])]!);
      }
  }
  for (const at of open) out.delete(at);
  return out;
}
// A tag a link's `</a>` closes, as a browser reads it: a phrasing element's. Not `<object>`,
// `<marquee>` or `<applet>`, which put a marker in the anchor's way, so the `</a>` ends nothing and
// the text after the link is the anchor's (`[Secret<object>](…) Tok7`), nor a block's.
const CLOSED_IN_A = /^<\/?(?:a|abbr|b|br|code|em|i|img|kbd|mark|s|small|span|strong|sub|sup|u|wbr)(?=[\s/>])/i;
// And the tags after which a browser's `</a>` closes nothing, so an anchor runs to the end: those
// that put a marker in its way (`<object>`, `<applet>`, `<marquee>`, `<template>`), a `<select>`,
// which ignores it, and foreign content (`<svg>`, `<math>`), whose special elements stand in its
// way. The sweep reads a link or anchor holding one to the text's end (`Destination.reach`).
const KEEPING = ["object", "applet", "marquee", "template", "select", "svg", "math"];
const KEEPS_A_OPEN = new RegExp(`^<(?:${KEEPING.join("|")})(?=[\\s/>])`, "i");
// And a raw-text or RCDATA element's start: its text runs to its own end tag, and a `</a>`
// before that is its text, so an anchor holding one left open runs on (`<a href=…>Tok6<xmp></a>`,
// then `Tok7` on the next line, is its text). `<plaintext>`'s never ends.
const RAW_ENDING = ["script", "style", "textarea", "title", "xmp", "iframe", "noembed", "noframes", "noscript"];
const RAW_NAMES = [...RAW_ENDING, "plaintext"];
const RAW_TEXT = new RegExp(`<(${RAW_NAMES.join("|")})(?=[\\s/>])`, "gi");
// Their end tags, a browser's: the name, then a space as HTML reads spaces, `/` or `>`.
const RAW_END = new RegExp(`<\\/(${RAW_ENDING.join("|")})(?=[\\t\\n\\f\\r />])`, "gi");
// Either, or a comment's start, anywhere in a tag's literal: commonmark.js writes an image's
// tags raw into its `alt="…"`, where a `"` in one ends the value, and what follows renders, a
// start in a value too (`![x<span title='" ><object x'>](…)`, or `'" ><!-- '`).
const KEEPS_OPEN_IN = new RegExp(`<!--|<(?:${[...KEEPING, ...RAW_NAMES].join("|")})(?=[\\s/>])`, "i");
/** Whether a tag (its literal) is one a link's `</a>` closes, holding no start that keeps it open. */
const closedInA = (literal: string) => CLOSED_IN_A.test(literal) && !KEEPS_OPEN_IN.test(literal);

/**
 * For `t`, whether its text from `a` to `b` (a link's text to its `]`, where its `</a>` goes;
 * an anchor's to where it ends) holds a tag after which a `</a>` at `b` closes nothing: one of
 * `KEEPS_A_OPEN`, or a `RAW_TEXT` start whose own element doesn't end before `b`, or a comment
 * that doesn't (one an HTML block leaves open runs on through the blocks after it, a `</a>`
 * in them too, to its `-->` as written). A raw-text start is read as written, in code or a
 * value too, which fails closed, and one CommonMark reads as no tag (`TAG`) as never ended.
 * Its element ends at its first end tag past its whole opening tag (a quoted value may hold
 * one) that a browser reads where the renderer puts it: written as a browser's (its name, then
 * a space as HTML reads spaces, `/` or `>`), and passed on as raw HTML (`renders`'s `strict`,
 * asked of them all at once, in `t`'s offsets: in code, escaped or as text, `</xmp x>` in a
 * paragraph, it's text). A `<script>` with a `<!--` before that ends never: in its escaped text
 * an end tag may end nothing. A comment counts where it may render (`renders`'s `loose` or
 * `held`), and
 * ends where a browser ends one (`-->` or `--!>`, or at once: `<!-->`, `<!--->`). Built once:
 * a prefix sum, and for these starts in order a sparse table of where each one ends, so each
 * span is asked in two binary searches. (Not the last start before `b` alone: an earlier one may be
 * left open where a later one, of another name, is closed: `<xmp></xmp x><textarea></textarea>`.)
 */
function unclosingIn(t: string, read: Reading): (a: number, b: number) => boolean {
  if (!t.includes("<")) return () => false;
  let keeps: Int32Array | undefined;
  let table: { starts: number[]; max: Int32Array[] } | undefined;
  // Where none ends: past any `b`.
  const never = t.length + 1;
  const build = () => {
    keeps = new Int32Array(t.length + 1);
    for (const m of t.matchAll(/<[A-Za-z][A-Za-z0-9-]*/g)) if (KEEPS_A_OPEN.test(t.slice(m.index, m.index + m[0].length + 1))) keeps[m.index + 1] = 1;
    for (let k = 1; k <= t.length; k++) keeps[k]! += keeps[k - 1]!;
    const found = [...t.matchAll(RAW_TEXT)];
    const comments: number[] = [];
    for (let k = t.indexOf("<!--"); k >= 0; k = t.indexOf("<!--", k + 1)) comments.push(k);
    // Each end tag of each name that renders, in order (`<plaintext>` has none), and each
    // comment that may: asked at once.
    const ends = new Map<string, number[]>();
    let opening = new Set<number>();
    let inline = new Set<number>(); // a paragraph's own comments
    if (found.length || comments.length) {
      const tags = found.length ? [...t.matchAll(RAW_END)] : [];
      const { loose, strict, held } = read.renders([...tags.map((m) => m.index), ...comments]);
      for (const m of tags) {
        if (!strict.has(m.index)) continue;
        const name = m[1]!.toLowerCase();
        if (!ends.has(name)) ends.set(name, []);
        ends.get(name)!.push(m.index);
      }
      opening = new Set(comments.filter((k) => loose.has(k) || held.has(k)));
      inline = new Set(comments.filter((k) => loose.has(k) && !read.onHtmlBlock(k)));
    }
    const starts: [number, number][] = [];
    const whole = new RegExp(TAG.source, "y");
    for (const m of found) {
      const name = m[1]!.toLowerCase();
      whole.lastIndex = m.index;
      const list = whole.test(t) ? ends.get(name) : undefined;
      let k = list ? list[firstAtOrAfter(list, whole.lastIndex)] : undefined;
      if (k !== undefined && name === "script" && (comments[firstAtOrAfter(comments, whole.lastIndex)] ?? never) < k) k = undefined;
      starts.push([m.index, k ?? never]);
    }
    if (opening.size) {
      // Where a browser ends each comment: each end found once, by binary search.
      const closes = (s: string) => {
        const out: number[] = [];
        for (let k = t.indexOf(s); k >= 0; k = t.indexOf(s, k + 1)) out.push(k);
        return out;
      };
      const dashes = closes("-->");
      // An end in a paragraph's text is written `--&gt;`, and ends nothing: one an HTML block
      // leaves open, or an image's alt lets open, ends at one on an HTML block's line (in a
      // paragraph's tag too, a browser's, which this leaves be: it reads further). A paragraph's
      // own ends at its first `-->`, as CommonMark ends it.
      const [rawDashes, rawBangs] = [dashes.filter((k) => read.onHtmlBlock(k)), closes("--!>").filter((k) => read.onHtmlBlock(k))];
      const first = (list: number[], k: number) => list[firstAtOrAfter(list, k)] ?? never;
      for (const k of opening) {
        const end = t[k + 4] === ">" || t.startsWith("->", k + 4) ? k + 4 : inline.has(k) ? first(dashes, k + 4) : Math.min(first(rawDashes, k + 4), first(rawBangs, k + 4));
        starts.push([k, end]);
      }
      starts.sort((x, y) => x[0] - y[0]);
    }
    // `max[j][i]`: the latest end of starts `i` to `i + 2^j - 1`.
    const max = [Int32Array.from(starts, ([, end]) => end)];
    for (let j = 1; 1 << j <= starts.length; j++) {
      const [prev, half] = [max[j - 1]!, 1 << (j - 1)];
      max.push(Int32Array.from({ length: starts.length - (1 << j) + 1 }, (_, i) => Math.max(prev[i]!, prev[i + half]!)));
    }
    table = { starts: starts.map(([k]) => k), max };
  };
  return (a, b) => {
    if (!keeps) build();
    if (keeps![Math.min(b, t.length)]! - keeps![Math.max(a, 0)]! > 0) return true;
    // The starts from `a` to before `b`, and the latest any of them ends.
    const { starts, max } = table!;
    const [i, j] = [firstAtOrAfter(starts, a), firstAtOrAfter(starts, b) - 1];
    if (i > j) return false;
    const level = 31 - Math.clz32(j - i + 1);
    return Math.max(max[level]![i]!, max[level]![j - (1 << level) + 1]!) >= b;
  };
}

// HTML's "special" elements a browser keeps open on its stack (not the void ones, which it doesn't
// push): a `</a>` with one of them open after the anchor's tag ends it only by the adoption agency,
// which moves the anchor past one at each of eight steps, then stops, leaving it open (`nestingIn`).
const SPECIAL = ["address", "applet", "article", "aside", "blockquote", "button", "caption", "center", "colgroup", "dd", "details", "dir", "div", "dl", "dt", "fieldset", "figcaption", "figure", "footer", "form", "h1", "h2", "h3", "h4", "h5", "h6", "header", "hgroup", "iframe", "li", "listing", "main", "marquee", "menu", "nav", "noembed", "noframes", "noscript", "object", "ol", "p", "plaintext", "pre", "script", "search", "section", "select", "style", "summary", "table", "tbody", "td", "template", "textarea", "tfoot", "th", "thead", "title", "tr", "ul", "xmp"];
const SPECIAL_START = new RegExp(`<(${SPECIAL.join("|")})(?=[\\t\\n\\f\\r />])`, "gi");
const SPECIAL_END = new RegExp(`<\\/(${SPECIAL.join("|")})(?=[\\t\\n\\f\\r />])`, "gi");
// How many the adoption agency moves an anchor past before it stops (its outer loop's limit).
const ADOPTION_STEPS = 8;
// And those that keep an anchor opened before them open, any one still open: a `<table>` puts it
// out of its `</a>`'s scope, and a cell or caption's marker hides it from the next `</a>` or `<a`
// (`<table><a href=…>`, `<td>`, a link, then `</td></table>`: the anchor runs on past them).
const SCOPED = new Set(["table", "td", "th", "caption"]);
// The special elements the renderer writes for blocks of its own: a page's end tag of one of these
// may close the renderer's (`<ul><li>`, then a list item, then the page's `</li>`: it closes the
// renderer's `<li>`, and the page's stays open).
const RENDERED = new Set(["li", "ul", "ol", "blockquote", "p", "h1", "h2", "h3", "h4", "h5", "h6", "pre"]);
// A start of one, as written.
const SCOPED_START = new RegExp(`<(?:${[...SCOPED].join("|")})[\\t\\n\\f\\r />]`, "i");
/**
 * For `t` (a join), whether an offset stands where a browser reads no tag, read across blocks
 * (`rendersAsHtml` reads each block from its own start): in a tag's span (a value an HTML block
 * leaves open runs on: `<span title="`, a blank line, `</a>`), or in a comment, processing
 * instruction, declaration or CDATA an HTML block opens, which runs on too. A comment ends at its
 * first `-->` or `--!>` on an HTML block's line (a paragraph writes its own `--&gt;`; one in a
 * paragraph's tag, which this leaves be, only reads further), or at once (`<!-->`, `<!--->`); the
 * others at their first `>` on an HTML block's line, or where the next other block starts, whose
 * tag the renderer opens with a `>` (`<p>`). An end tag, `</a>`, anchor or link there ends nothing.
 * Built once, on the first offset asked.
 */
function unrenderedIn(t: string, read: Reading): (k: number) => boolean {
  let inside: ((k: number) => boolean) | undefined;
  const build = () => {
    const spans: [number, number][] = tagsIn(t).map((tag): [number, number] => [tag.at, tag.end]);
    // A comment's start; or a bogus comment's: a processing instruction, any other `<!` (a
    // declaration, CDATA, `<!-x`), or `</` and no letter (`</1`).
    const openers = [...t.matchAll(/<!--|<\?|<!|<\/(?![A-Za-z>])/g)].filter((m) => read.onHtmlBlock(m.index));
    if (openers.length) {
      const starts = [0];
      for (let i = t.indexOf("\n"); i >= 0; i = t.indexOf("\n", i + 1)) starts.push(i + 1);
      const lineEnd = (l: number) => (l + 1 < starts.length ? starts[l + 1]! - 1 : t.length);
      const raw = (k: number) => read.onHtmlBlock(k);
      const all = (needle: string) => {
        const out: number[] = [];
        for (let k = t.indexOf(needle); k >= 0; k = t.indexOf(needle, k + 1)) if (raw(k)) out.push(k);
        return out;
      };
      const [dashes, bangs] = [all("-->"), all("--!>")];
      const first = (list: number[], k: number) => list[firstAtOrAfter(list, k)] ?? t.length;
      // Each `>`, once: the first on a line found by binary search (an `indexOf` from each line
      // scanned to the next `>` again and again: quadratic on a page with few).
      const gts: number[] = [];
      for (let k = t.indexOf(">"); k >= 0; k = t.indexOf(">", k + 1)) gts.push(k);
      const gtOn = (from: number, l: number) => {
        const k = first(gts, from);
        return k < lineEnd(l) ? k : -1;
      };
      // Where a bogus comment that runs past line `l`'s end ends: on each later line, read from the
      // last, where the renderer writes a tag at its start (a container's, or a block's other than
      // a tight list's paragraph, which has no `<p>`), or the first `>` on an HTML block's line.
      let after: Int32Array | undefined;
      const bogusAfter = (l: number) => {
        if (!after) {
          after = new Int32Array(starts.length + 1).fill(t.length);
          for (let i = starts.length - 1; i >= 0; i--) {
            if (starts[i]! >= t.length) continue;
            const gt = gtOn(starts[i]!, i);
            after[i] = read.opensWithTag(starts[i]!) ? starts[i]! : read.onHtmlBlock(starts[i]!) && gt >= 0 ? gt + 1 : after[i + 1]!;
          }
        }
        return after[l + 1]!;
      };
      for (const m of openers) {
        const k = m.index;
        if (m[0] === "<!--") {
          const end = t[k + 4] === ">" || t.startsWith("->", k + 4) ? k + 4 : Math.min(first(dashes, k + 4), first(bangs, k + 4));
          spans.push([k, end]);
        } else {
          const l = lineAt(starts, k);
          const gt = gtOn(k + 2, l);
          spans.push([k, gt >= 0 ? gt + 1 : bogusAfter(l)]);
        }
      }
    }
    inside = insideAny(spans);
  };
  return (k) => {
    if (!inside) build();
    return inside!(k);
  };
}

/**
 * For `t`, whether its text from `a` to `b` (an anchor's from its tag to where it ends; a link's
 * text to its `]`) opens elements a `</a>` at `b` can't close: eight or more of HTML's special
 * elements still open there (the adoption agency stops after moving the anchor past eight, and
 * leaves it open: `<a href=…>Tok6` and nine `<div>`s in an HTML block, `</a>`, then `Tok7`; a
 * heading's link too), or a `<table>`, cell or caption (`SCOPED`).
 * Read as a stack that never holds fewer than a browser's: each start that may render (`loose`)
 * pushed, and an end tag that renders (`strict`) popping its element only where that's the last
 * still open, the stack's top. One further down a browser may have closed already, or never
 * opened (a `<p>` a `<div>` after it closes, an escaped `\<p>`): popping to it took the elements
 * above it, which a browser keeps (`<p>`, nine `<div>`s, `</p>`, `</a>`: the anchor stays open).
 * Popping the top is sound either way: an element a browser has, it closes; one it hasn't takes
 * none of its own. Unless the renderer wrote one of that name above it, which `t` doesn't hold:
 * an end tag of a name it writes (`RENDERED`) pops only within its start's block. Any other end tag, and a start a browser closes by another (`<li>`), stays
 * on the stack: that only reads more as open. (The `<tbody>` and `<tr>` a browser adds come only
 * in a table, which counts already.) `extra`: special elements the renderer adds itself, which
 * `t` doesn't hold (`destinations`' `ownBlocks`). So, at `b`, those opened after `a` are the depth
 * there less the least depth from `a` to `b` (a stack loses only its top), each found by a
 * sparse table in constant time.
 */
function nestingIn(t: string, read: Reading, unrenderedAt?: (k: number) => boolean): ((a: number, b: number, extra?: number) => boolean) & { never: boolean } {
  // Too few to reach eight, with `extra` (the renderer's own, `destinations`), and no table, cell or
  // caption: nothing to read.
  const specials = t.match(SPECIAL_START)?.length ?? 0;
  const few = specials < ADOPTION_STEPS && !SCOPED_START.test(t);
  let index: { at: number[]; depth: Int32Array[]; scoped: Int32Array[] } | undefined;
  const build = () => {
    const starts = [...t.matchAll(SPECIAL_START)];
    const ends = [...t.matchAll(SPECIAL_END)];
    const { loose, strict, held } = read.renders([...starts.map((m) => m.index), ...ends.map((m) => m.index)]);
    // A start that may render, or one held where a browser may yet read it (past a processing
    // instruction's first `>`, say). Not an end tag where a browser reads no tag across blocks
    // (`unrenderedIn`: a value or comment an HTML block leaves open holds it, `<!--`, a blank
    // line, `</div>`), though its own block reads it as one (`strict`).
    const unrendered = !ends.length ? () => false : (unrenderedAt ?? unrenderedIn(t, read));
    const events: [number, string, boolean][] = [
      ...starts.filter((m) => loose.has(m.index) || held.has(m.index)).map((m): [number, string, boolean] => [m.index, m[1]!.toLowerCase(), true]),
      ...ends.filter((m) => strict.has(m.index) && !unrendered(m.index)).map((m): [number, string, boolean] => [m.index, m[1]!.toLowerCase(), false]),
    ].sort((x, y) => x[0] - y[0]);
    // Each open one's name, and the leaf block its start stands in.
    const stack: [string, LeafBlock | undefined][] = [];
    let scoped = 0; // tables, cells and captions open
    const at: number[] = [];
    const depth: number[] = [];
    const open: number[] = [];
    for (const [k, name, start] of events) {
      if (start) {
        stack.push([name, RENDERED.has(name) ? read.leafAt(k) : undefined]);
        if (SCOPED.has(name)) scoped++;
      } else if (stack.at(-1)?.[0] === name && (!RENDERED.has(name) || read.leafAt(k) === stack.at(-1)![1])) {
        // (One the renderer writes too, only in its start's block: past a block boundary the
        // renderer may have opened one of that name above it, which a browser closes instead.)
        stack.pop();
        if (SCOPED.has(name)) scoped--;
      }
      at.push(k);
      depth.push(stack.length);
      open.push(scoped);
    }
    // `table[j][i]`: the least of `values` from `i` to `i + 2^j - 1`.
    const sparse = (values: number[]) => {
      const out = [Int32Array.from(values)];
      for (let j = 1; 1 << j <= values.length; j++) {
        const [prev, half] = [out[j - 1]!, 1 << (j - 1)];
        out.push(Int32Array.from({ length: values.length - (1 << j) + 1 }, (_, i) => Math.min(prev[i]!, prev[i + half]!)));
      }
      return out;
    };
    index = { at, depth: sparse(depth), scoped: sparse(open) };
  };
  // (`never`: with no `extra`, it answers no: none to read.)
  return Object.assign((a: number, b: number, extra = 0) => {
    if (few && specials + extra < ADOPTION_STEPS) return false;
    if (extra >= ADOPTION_STEPS) return true;
    if (!index) build();
    const { at, depth, scoped } = index!;
    // The events from `a` to before `b`.
    const [i, j] = [firstAtOrAfter(at, a), firstAtOrAfter(at, b) - 1];
    if (i > j) return false;
    const opened = (table: Int32Array[]) => {
      const level = 31 - Math.clz32(j - i + 1);
      const least = Math.min(table[level]![i]!, table[level]![j - (1 << level) + 1]!, i > 0 ? table[0]![i - 1]! : 0);
      return table[0]![j]! - least;
    };
    return opened(depth) + extra >= ADOPTION_STEPS || opened(scoped) > 0;
  }, { never: few });
}

// CommonMark's end tag of an anchor, on one line, as the anchor probe reads one (sticky: set
// `lastIndex` before each use).
const PLAIN_A_END = /<\/a[ \t]*>/iy;
const plainAEnd = (t: string, k: number) => {
  PLAIN_A_END.lastIndex = k;
  return PLAIN_A_END.test(t);
};

/** Whether an odd run of `\` stands right before offset `k` of `s`: what's at `k` is escaped. */
function escapedAt(s: string, k: number): boolean {
  let n = 0;
  while (s[k - 1 - n] === "\\") n++;
  return n % 2 === 1;
}

/**
 * What `unclosingIn` asks of the text a join is of, in the join's offsets: `rendersAsHtml`'s
 * answers, and whether an offset stands on an HTML block's line.
 */
type Reading = {
  renders: (ats: number[]) => { loose: Set<number>; strict: Set<number>; held: Set<number> };
  onHtmlBlock: (k: number) => boolean;
  // The leaf block holding `k`, if any (by identity: one per block).
  leafAt: (k: number) => LeafBlock | undefined;
  // Whether the renderer writes a tag (a `>`) at the start of the line holding `k`: a container
  // starts there, or a leaf block other than an HTML block or a tight list's paragraph.
  opensWithTag: (k: number) => boolean;
};

/** A `Reading` of `text`, for a join whose offset `k` is `offset(k)` in it. */
function readingOf(text: string, offset: (k: number) => number): Reading {
  let lineStarts: number[] | undefined;
  let containerStarts: Set<number> | undefined;
  // The line of `text` holding offset `k` of the join.
  const lineOf = (k: number) => {
    if (!lineStarts) {
      lineStarts = [0];
      for (let i = text.indexOf("\n"); i >= 0; i = text.indexOf("\n", i + 1)) lineStarts.push(i + 1);
    }
    return lineAt(lineStarts, offset(k));
  };
  // The type of the leaf block holding it, if any (none on a blank line).
  const blockType = (k: number) => leafBlocks(text).get(lineOf(k))?.type;
  return {
    renders: (ks) => {
      const answer = rendersAsHtml(text, ks.map(offset));
      const pick = (set: Set<number>) => new Set(ks.filter((k) => set.has(offset(k))));
      return { loose: pick(answer.loose), strict: pick(answer.strict), held: pick(answer.held) };
    },
    onHtmlBlock: (k) => blockType(k) === "html_block",
    leafAt: (k) => leafBlocks(text).get(lineOf(k)),
    opensWithTag: (k) => {
      const all = leafBlocks(text);
      const l = lineOf(k);
      containerStarts ??= new Set((CONTAINER_SPANS.get(all) ?? []).map(([s]) => s));
      if (containerStarts.has(l)) return true;
      const leaf = all.get(l);
      return leaf !== undefined && leaf.span[0] === l && leaf.type !== "html_block" && !leaf.bare;
    },
  };
}

/**
 * For spans (`[start, end)`, in any order, overlapping or not), whether an offset lies strictly
 * inside one: past its start, before its end. Sorted once; each asked by binary search.
 */
function insideAny(given: [number, number][]): (k: number) => boolean {
  const spans = [...given].sort((x, y) => x[0] - y[0]);
  const starts = spans.map(([x]) => x);
  // The farthest any span starting there or before ends: they may overlap.
  let farthest = 0;
  const ends = spans.map(([, y]) => (farthest = Math.max(farthest, y)));
  return (k) => {
    const i = firstAtOrAfter(starts, k) - 1;
    return i >= 0 && k < ends[i]!;
  };
}

/** The index of the first of `list` (in order) at `k` or after, by binary search. */
function firstAtOrAfter(list: number[], k: number): number {
  let [lo, hi] = [0, list.length];
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (list[mid]! < k) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/**
 * Which of `ats` (offsets in `text`, each a `</a` as written) a browser reads as an anchor's
 * end tag where commonmark.js's HTML puts it: written as one (`</a` then a space, `/` or `>`,
 * as HTML reads spaces: `</a` and a no-break space is no end tag of an anchor's), and passed on
 * as raw HTML (`rendersAsHtml`'s `strict` answer: in code, a comment, a value, a raw-text
 * element's text, a link's destination or an image's description, or escaped, it's text).
 * Each other closes nothing, and an anchor's text runs past it (`1. <a href=…>Tok6 \`</a>\``,
 * a quote, then `Tok7</a>`). `rendered`: that answer, if asked already (or the `loose` one, for
 * those that may).
 */
export function closersRendering(text: string, ats: number[], rendered?: Set<number>): Set<number> {
  const shaped = ats.filter((at) => /^<\/a[\t\n\f\r />]/i.test(text.slice(at, at + 4)));
  if (!shaped.length) return new Set();
  const answer = rendered ?? rendersAsHtml(text, shaped).strict;
  return new Set(shaped.filter((at) => answer.has(at)));
}

/**
 * Whether every `<` in `html` (an anchor's text, to its `</a>`) starts a whole tag that `</a>`
 * closes (`CLOSED_IN_A`): its `>` before the `</a>`, which a `"` left open in a value would hold
 * (`<span title="</a>">`). Otherwise the `</a>` may end nothing, and the text after it is the
 * anchor's (`<a href=…>Tok6<object></a> Tok7`).
 */
export function closedInAnchor(html: string): boolean {
  const whole = new RegExp(`${TAG.source}|</[A-Za-z][A-Za-z0-9-]*\\s*>`, "y");
  for (let i = html.indexOf("<"); i >= 0; i = html.indexOf("<", i + 1)) {
    whole.lastIndex = i;
    const m = whole.exec(html);
    if (!m || !closedInA(m[0])) return false;
    i += m[0].length - 1;
  }
  return true;
}

/**
 * Which of `spans` (`[start, end)` in `text`) lie in one CommonMark leaf block, their first
 * character and their last: the pass in place cuts out only those. One from a block into the next
 * ends the first elsewhere: a `[` in a fence paired with a `]` after it took the fence's closer,
 * and the rest of the page read as code, where the sweep after takes a link's destination line
 * alone (`textLine`), and its label above (`[Signing`) stayed. Any other is left whole, for the
 * sweep, which replaces lines and deletes none. (A span on one line no block holds counts too.)
 */
export function withinBlocks(text: string, spans: [number, number][]): boolean[] {
  if (!spans.length) return [];
  text = lineEnds(text);
  const blocks = leafBlocks(text);
  const starts = [0];
  for (let i = text.indexOf("\n"); i >= 0; i = text.indexOf("\n", i + 1)) starts.push(i + 1);
  return spans.map(([s, e]) => {
    const [a, b] = [lineAt(starts, s), lineAt(starts, Math.max(s, e - 1))];
    return a === b || (blocks.get(a) !== undefined && blocks.get(a)?.span === blocks.get(b)?.span);
  });
}

/**
 * `text` with each of `cuts` (`[start, end, replacement]`, in order, apart) put in, where it
 * changes nothing the sweep reads around them; otherwise undefined, and the sweep reads the text
 * as it was. The pass in place cuts, and the sweep reads what's left: a cut that changed what it
 * reads left a hidden link's label. So, checked by parsing what's left:
 * - The same leaf blocks, each moved by the line breaks cut above it. A cut holding the `?>` that
 *   ended an HTML block made the rest of the page that block, where the sweep reads no link. One
 *   change is allowed: a cut at a paragraph's start may leave the placeholder reading as a
 *   definition of its own label (`[restricted page]: required`, in a term list), as it always
 *   has, where that definition is its first line alone. One that ran on, a title over the lines
 *   after, hid them, and once the sweep took one of those, its label showed.
 * - The same destinations outside the cuts, as the sweep reads them, each to the same lines
 *   (`keepsReadings`). A cut that took a backtick paired the one before it with one after it,
 *   over an anchor's tag; one in an HTML block that took a comment's `-->` hid the anchor after it
 *   in the comment: either way the sweep read no anchor there, and its text in the next block
 *   stayed. And one that took the `[` another link's `]` pairs with left that link's text.
 */
export function cutKeepingReading(text: string, cuts: [number, number, string][]): string | undefined {
  let out = "";
  let at = 0;
  for (const [s, e, r] of cuts) {
    out += text.slice(at, s) + r;
    at = e;
  }
  out += text.slice(at);
  if (!cuts.length) return out;
  // Read with each lone `\r` as a line ending, as CommonMark and a browser read one: offsets stay.
  const [read, cut] = [lineEnds(text), lineEnds(out)];
  // Where each line of `text` stands in `out`.
  const moved = movedLines(read, cuts);
  return keepsBlocks(read, cut, cuts, moved) && keepsReadings(read, cut, cuts, moved) ? out : undefined;
}

/** Whether `out` holds `text`'s leaf blocks, each moved (`moved`, by line), as `cutKeepingReading` says. */
function keepsBlocks(text: string, out: string, cuts: [number, number, string][], moved: number[]): boolean {
  // Each leaf block once (its lines share one span), by its lines and type. Not a container left
  // empty (a list item, the document), which `leafBlocks` counts: it holds nothing to read.
  const each = (blocks: ReturnType<typeof leafBlocks>) =>
    [...new Set([...blocks.values()].map((b) => b.span))].map((span) => ({ span, type: blocks.get(span[0])!.type })).filter(({ type }) => LEAF_BLOCKS.has(type));
  // `text` first: `withinBlocks` read it last, so its blocks are at hand.
  const was = each(leafBlocks(text));
  const keys = each(leafBlocks(out)).map(({ span: [a, b], type }) => `${a}:${b}:${type}`);
  const after = new Set(keys);
  // The lines of `out` a cut starts, past their container markers: where the placeholder may
  // begin a definition.
  const outStarts = [0];
  for (let i = out.indexOf("\n"); i >= 0; i = out.indexOf("\n", i + 1)) outStarts.push(i + 1);
  const defining = new Set<number>();
  let shift = 0;
  for (const [s, e, r] of cuts) {
    const line = lineAt(outStarts, s + shift);
    if (CONTAINER.exec(out.slice(outStarts[line], s + shift))![0].length === s + shift - outStarts[line]!) defining.add(line);
    shift += r.length - (e - s);
  }
  const before = was.flatMap(({ span: [a, b], type }) => {
    const [x, y] = [moved[a]!, moved[b]!];
    if (after.has(`${x}:${y}:${type}`) || type !== "paragraph" || !defining.has(x)) return [`${x}:${y}:${type}`];
    // Its first line a definition, alone: the rest of it, if any, the same paragraph.
    return x === y ? [] : [`${x + 1}:${y}:${type}`];
  });
  // As lists: two of `text`'s blocks a cut ran together are one key twice.
  const [x, y] = [before.sort(), keys.sort()];
  return x.length === y.length && x.every((key, i) => key === y[i]);
}

/**
 * Whether the sweep reads the same destinations in `out` as in `text` outside `cuts`, each to the
 * same lines (`moved`): a tag's from its `<` to its end, an anchor's to its `</a>`; a link's or a
 * definition's from where its text starts (`textLine`) to its end, and its title's line. Not one
 * in a cut, nor one in a replacement (the placeholder may read as a definition of its own label).
 */
function keepsReadings(text: string, out: string, cuts: [number, number, string][], moved: number[]): boolean {
  // Where each replacement stands in `out`.
  const placed: [number, number][] = [];
  let shift = 0;
  for (const [s, e, r] of cuts) {
    placed.push([s + shift, s + shift + r.length]);
    shift += r.length - (e - s);
  }
  // Whether offset `k` lies in one of `spans` (in order, apart): the first ending past it, by binary search.
  const inside = (spans: [number, number][]) => (k: number) => {
    let [lo, hi] = [0, spans.length];
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (spans[mid]![1] <= k) lo = mid + 1;
      else hi = mid;
    }
    return lo < spans.length && spans[lo]![0] <= k;
  };
  const [inCut, inPlaced] = [inside(cuts.map(([s, e]): [number, number] => [s, e])), inside(placed)];
  const same = (a: string[], b: string[]) => {
    if (a.length !== b.length) return false;
    [a, b] = [a.sort(), b.sort()];
    return a.every((x, i) => x === b[i]);
  };
  // Tags, as `tagDestinations` reads them: a cut that took a backtick paired the ones around it
  // over an anchor's tag, and one that took a comment's `-->` hid it in the comment.
  if (/<[A-Za-z]/.test(text) || /<[A-Za-z]/.test(out)) {
    const key = (d: Destination, line: (l: number) => number) => `${d.dest}\u0000${line(d.lines[0])}:${line(d.lines[1])}`;
    const before = tagDestinations(text).filter((d) => !inCut(d.at!)).map((d) => key(d, (l) => moved[l]!));
    const after = tagDestinations(out).filter((d) => !inPlaced(d.at!)).map((d) => key(d, (l) => l));
    if (!same(before, after)) return false;
  }
  // Links and definitions, as `linkReadings` reads them: a cut that took the `[` another link's
  // `]` pairs with (in a title, after an escaped `\[` no link holds) left that link's text.
  const key = (d: Destination & { place: Place }, blocks: ReturnType<typeof leafBlocks>, line: (l: number) => number) =>
    `${d.dest}\u0000${line(textLine(d, blocks))}:${line(d.lines[1])}:${d.title === undefined ? "" : line(d.title)}`;
  // `out` first: `keepsBlocks` read it last, so its blocks are at hand.
  const now = leafBlocks(out);
  const after = linkReadings(out).filter((d) => !inPlaced(d.place.bracket)).map((d) => key(d, now, (l) => l));
  const was = leafBlocks(text);
  const before = linkReadings(text).filter((d) => !inCut(d.place.bracket)).map((d) => key(d, was, (l) => moved[l]!));
  return same(before, after);
}

/**
 * For each line of `text` (ending at `\n`), its line in `text` with `cuts` put in: one that starts
 * inside a cut, the cut's last. What a pass in place owes the sweep moves so (`inPlaceSpans`).
 */
export function movedLines(text: string, cuts: [number, number, string][]): number[] {
  const breaks = (s: string) => s.split("\n").length - 1;
  const starts = [0];
  for (let i = text.indexOf("\n"); i >= 0; i = text.indexOf("\n", i + 1)) starts.push(i + 1);
  const moved: number[] = [];
  let k = 0;
  let by = 0;
  starts.forEach((p, line) => {
    for (; k < cuts.length && cuts[k]![1] <= p; k++) by += breaks(cuts[k]![2]) - breaks(text.slice(cuts[k]![0], cuts[k]![1]));
    const inside = k < cuts.length && cuts[k]![0] < p;
    moved.push(inside ? lineAt(starts, cuts[k]![0]) + by + breaks(cuts[k]![2]) : line + by);
  });
  return moved;
}

/**
 * The lines of `text` (ending at `\n`) of each CommonMark leaf block holding one of `offsets`. An
 * offset no block holds, its own line.
 */
export function blockLines(text: string, offsets: number[]): Set<number> {
  const out = new Set<number>();
  if (!offsets.length) return out;
  const blocks = leafBlocks(text);
  const starts = [0];
  for (let i = text.indexOf("\n"); i >= 0; i = text.indexOf("\n", i + 1)) starts.push(i + 1);
  // Each block once: a paragraph with a link on every line was quadratic.
  const seen = new Set<number>();
  for (const at of offsets) {
    const line = lineAt(starts, at);
    const [a, b] = blocks.get(line)?.span ?? [line, line];
    if (seen.has(a)) continue;
    seen.add(a);
    for (let k = a; k <= b; k++) out.add(k);
  }
  return out;
}

/**
 * `text` with each lone `\r`, a line ending to CommonMark, as `\n`: read so, each of its lines
 * is one of `leafBlocks`'s (one line can't hold two blocks), and every offset stays.
 */
const lineEnds = (text: string) => text.replace(/\r(?!\n)/g, "\n");

// A delimiter row as any GFM renderer may read one, its container markers aside: dashes, pipes,
// colons and spaces alone (a form feed or vertical tab as one too, as cmark-gfm's), a dash among
// them (`|---|:-:|`, `--- | ---`, `:--`). Its first dash pinned, so a long run of them is read in
// linear time.
const DELIMITER_SHAPED = /^[|: \t\v\f]*-[-|: \t\v\f]*$/;
// A line blank in its block quotes (each marker indented three spaces at most): any table, and
// any paragraph, ends there.
const BLANK_IN_QUOTES = /^(?: {0,3}>)*[ \t]*$/;
// A line's block quote markers and spaces before its content, as written.
const LEADING = /^[ \t>]*/;
// What a table's row written with no pipe before it may start with: nothing that opens a block
// GFM may open there and commonmark.js not (an empty list item, one from `2.`, a tag alone).
const ROW_TEXT = /^[^\d\-*+<]/;

// A `|` with nothing after it: a row of one empty cell to the page view, and none on GitHub.
const BARE = /^\|[ \t]*$/;

/** What a GFM renderer may read otherwise than commonmark.js, which has no tables (`gfmTableLines`). */
export type GfmTables = {
  /** Whether offsets `a` to `b` touch a line from a table's header row to the next line blank in its block quotes (or to the end). */
  held: (a: number, b: number) => boolean;
  /** The same, from the first line of the header row's paragraph on (past the last blank line before it). */
  around: (a: number, b: number) => boolean;
  /** Whether one of those lines holds a `]:`: a definition there may be one to commonmark.js alone. */
  defines: boolean;
  /** Whether offsets `a` to `b` touch a line from the first that isn't a plain row on (to the end), if any. */
  tail: (a: number, b: number) => boolean;
  /** Each table before that line, holding only plain rows: its header row's line, and the one after its last (`tableRows`). */
  plain: [number, number][];
};

/**
 * For `text`, the lines a GFM renderer may read otherwise than commonmark.js, which has no tables:
 * from each line a delimiter row follows (a table's header row, read loosely so as to take every
 * renderer's: a dash and only `-|:` and spaces, with a pipe or colon in it or a pipe in the line
 * before, its container markers aside) to the next line blank in its block quotes, where a table
 * and any paragraph end (`held`). Each cell's marker hides an anchor before the table from a link,
 * anchor or `</a>` in it, and the browser rebuilds the anchor around the table; and what runs into
 * the header row from the line before is none to GFM, which reads the lines before as a paragraph
 * of their own. So nothing there ends an anchor (`anchorEnds`, and the pass in place). And from
 * the first of those lines before (`around`), what commonmark.js reads as code, a comment or a
 * tag's value, one it pairs or ends in the table's lines, GFM may not: an anchor there may render
 * (`destinations`), and a definition there may be none to GFM (`defines`).
 * Past the delimiter row, only a plain row keeps that to the blank line: one whose block quote
 * markers and spaces start with the delimiter row's as written (so in the same containers, at its
 * column or past it, where columns summed read a `>` moved right as in place; a `>` more opens a
 * block quote to commonmark.js too), and that,
 * as the delimiter row starts with a pipe or not, starts with a pipe, or with nothing that may open
 * a block. Past any other line, both run to the end of the page (and `around`, so every anchor
 * after renders, and `defines`, so no reference ends one), and so does `tail`, from that line. GFM may end the table there, or a
 * container commonmark.js reads that line in lazily, and then open blocks commonmark.js doesn't,
 * and the two read on otherwise past the blank line: a list GFM closed, so an indented line is code
 * to one and a link to the other; a list item from `2.` GFM opens, holding a fence; an HTML block a
 * tag alone opens after a table, swallowing a fence, or the rows after. Lines end at `\r` too, as
 * CommonMark's do. Read once, each line in turn; undefined where no line is.
 */
export function gfmTableLines(text: string): GfmTables | undefined {
  const lines = text.split(/\r\n|\r|\n/);
  // The lines each span holds, prefix sums: `held[l]` is how many come before line `l`.
  let held: Int32Array | undefined;
  let around: Int32Array | undefined;
  let defines = false;
  // The first line past a delimiter row that isn't a plain row, if any.
  let tail = Infinity;
  const plain: [number, number][] = [];
  // A line with its container markers aside (a list's too: `* |---|` is the row `|---|`). With no
  // pipe or colon in it, and no pipe in the line before, it's a setext heading's underline, `---`.
  const delimits = (line: string, header: string) => {
    const row = line.replace(CONTAINER, "");
    return DELIMITER_SHAPED.test(row) && (/[|:]/.test(row) || header.includes("|"));
  };
  for (let l = 1; l < lines.length; l++) {
    if (BLANK_IN_QUOTES.test(lines[l - 1]!) || !delimits(lines[l]!, lines[l - 1]!)) continue;
    let end = l + 1;
    while (end < lines.length && !BLANK_IN_QUOTES.test(lines[end]!)) end++;
    const lead = LEADING.exec(lines[l]!)![0];
    const piped = lines[l]!.startsWith("|", lead.length);
    for (let k = l + 1; k < end; k++) {
      const own = LEADING.exec(lines[k]!)![0];
      const rest = lines[k]!.slice(own.length);
      if (!own.startsWith(lead) || !(piped ? rest.startsWith("|") : ROW_TEXT.test(rest))) {
        [tail, end] = [k, lines.length];
        break;
      }
    }
    if (tail === Infinity) plain.push([l - 1, end]);
    let first = l - 1;
    // (Back to a blank line, as the span before ended at one: each line read once.)
    while (first > 0 && !BLANK_IN_QUOTES.test(lines[first - 1]!)) first--;
    held ??= new Int32Array(lines.length + 1);
    around ??= new Int32Array(lines.length + 1);
    for (let k = first; k < end; k++) {
      around[k + 1] = 1;
      if (k >= l - 1) held[k + 1] = 1;
      if (lines[k]!.includes("]:")) defines = true;
    }
    l = end;
  }
  if (!held || !around) return undefined;
  for (let k = 1; k <= lines.length; k++) {
    held[k]! += held[k - 1]!;
    around[k]! += around[k - 1]!;
  }
  const starts = [0];
  for (const m of text.matchAll(/\r\n|\r|\n/g)) starts.push(m.index + m[0].length);
  const touches = (sums: Int32Array) => (a: number, b: number) => sums[lineAt(starts, Math.max(a, b)) + 1]! - sums[lineAt(starts, Math.min(a, b))]! > 0;
  const tailAt = tail < lines.length ? starts[tail]! : Infinity;
  return { held: touches(held), around: touches(around), defines, tail: (a, b) => Math.max(a, b) >= tailAt, plain };
}

/**
 * The lines of `text` (ending at `\n`) every reader takes for a row of a table, each from the `|` that starts it: a
 * header row's, with its number of cells, and the rows' under it, each with 0. Of `gfmTableLines`'s tables, read
 * loosely to miss none, only one that's a table to any renderer: of plain rows alone; its delimiter row of as many
 * cells as its header row, counted as each counts them; in a paragraph (not code or raw HTML), whose first line, its
 * header row and each row stand in the containers of the delimiter row, at its column. The rows end at one that
 * doesn't (GitHub reads one indented four more as code), and at a `|` alone, which ends the table there too.
 */
export function tableRows(text: string): Map<number, number> {
  const rows = new Map<number, number>();
  // (A lone `\r` ends CommonMark's lines, and not these.)
  const tables = text.includes("|") && !/\r(?!\n)/.test(text) ? (gfmTableLines(text)?.plain ?? []) : [];
  if (!tables.length) return rows;
  const lines = text.split(/\r?\n/);
  const blocks = leafBlocks(text);
  // A list item's first line holds its marker, and the lines after it as many spaces.
  const lead = (l: number) => CONTAINER.exec(lines[l]!)![0].replace(/[^\s>]/g, " ");
  for (const [head, end] of tables) {
    const block = blocks.get(head);
    const at = LEADING.exec(lines[head + 1]!)![0];
    const header = lines[head]!.slice(lead(head).length);
    if (block?.type !== "paragraph" || lead(head) !== at || lead(block.span[0]) !== at) continue;
    // An escaped `\` before a `|` ends a cell on GitHub alone, and it trims fewer characters as spaces.
    const cells = header.startsWith("|") && !BARE.test(header) && !header.includes("\\\\|") && !/[^\S \t]$/.test(header) ? cellsOf(header).length : 0;
    if (!cells || !lines[head + 1]!.startsWith("|", at.length) || delimiterRow(lines[head + 1]!.slice(at.length))?.length !== cells) continue;
    rows.set(head, cells);
    for (let l = head + 2; l < end && LEADING.exec(lines[l]!)![0] === at && !BARE.test(lines[l]!.slice(at.length)); l++) rows.set(l, 0);
  }
  return rows;
}

/**
 * Where an anchor's text may end in `t` (joined from `text`; `offset` maps an offset in `t` to
 * one in `text`), each list in order: each `</a>`; each raw `<a` tag, which closes it where it
 * renders; and where each other link starts, which a browser closes it at too (Codex: a markdown
 * link below an unclosed one rendered outside it). Those links are an inline link's `[`, a
 * reference's to a label `text` defines, and an autolink, each only where commonmark.js renders
 * an `<a>` there (`linksRendering`): not a `[x](y z)` that is no link, an autolink in code or an
 * HTML block, or a link in an image's description, which is its alt text. Nor an image's, which
 * closes nothing, nor one a code span or tag may hold, which `linkTextStarts` can't place.
 */
function anchorEnds(t: string, text: string, offset: (k: number) => number, tables?: GfmTables, starts: number[] = [0]): { closes: number[]; anchors: number[]; links: number[]; tabled?: Map<number, boolean> } {
  const closes: number[] = [];
  const anchors: number[] = [];
  for (const m of t.matchAll(/<(\/?)a(?=[\s/>])/gi)) (m[1] ? closes : anchors).push(m.index);
  // Autolinks, a URL's and an email address's, as CommonMark reads them.
  const links = [...t.matchAll(/<[A-Za-z][A-Za-z0-9+.-]{1,31}:[^\s<>]*>|<[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*>/g)].map((m) => m.index);
  // Over whole tags: the anchor's own tag holds no link after it (Codex, round 11).
  const opens = linkTextStarts(t, true);
  const defined = text.includes("]:") ? definitionsIn(text) : undefined;
  // An image's `!` makes no link, unless it's escaped (`\![x](…)` is a link).
  const image = (o: number) => t[o - 1] === "!" && !escapedAt(t, o - 1);
  // Where each link's last character stands, where a GFM table's lines may hold it (`table`,
  // below): an inline link's `)`, a reference's label's `]`, a shortcut's own.
  const table = tables?.held;
  const extent = new Map<number, number>();
  // Only one whose `[` is placed for sure, as before: counted where a code span or tag may hold
  // its bracket, where the probe said it renders, it ended anchors a browser keeps open past it
  // (review, rounds 3, 6 and 7), and read on past, it only takes more.
  for (const [i, { open: o, sure }] of opens) {
    if (!sure || image(o)) continue; // (one with no `[` isn't sure)
    if (t[i + 1] === "(") {
      links.push(o);
      // (Sure, its `[` stands in no tail read before it: so these are read apart, in linear time.)
      if (table) extent.set(o, Math.min(linkTail(t, i, t.length), t.length) - 1);
    } else if (defined && !tables?.defines && t[i + 1] !== ":") {
      // (Not where a table's paragraph holds a `]:`: its definition may be none to GFM, read apart
      // from the table's lines, and a reference to it text there, anywhere on the page.)
      // A full or collapsed reference names its label after it; a shortcut, its text. Neither
      // longer than CommonMark's 999 characters, so each is read in bounded time (Codex, round
      // 8: brackets nested 65,536 deep were each read whole).
      let label = "";
      let last = i;
      if (t[i + 1] === "[") {
        const close = t.slice(i + 2, i + 1003).indexOf("]");
        if (close < 0) continue;
        label = t.slice(i + 2, i + 2 + close);
        last = i + 2 + close;
      }
      if (!label && i - o > 1000) continue;
      if (defined.has(normalLabel(label || t.slice(o + 1, i)))) {
        links.push(o);
        extent.set(o, last);
      }
    }
  }
  const rendering = links.length ? linksRendering(text, links.map(offset)) : new Set<number>();
  const rendered = [...new Set(links)].filter((k) => rendering.has(offset(k))).sort((a, b) => a - b);
  if (!table) return { closes, anchors, links: rendered };
  // And `tabled`: each that touches a GFM table's lines from its start to its end (`gfmTableLines`),
  // where a cell's marker may hide the anchor from it, or GFM read it as none; true where it's a
  // `</a>` or `<a` standing wholly on one line (`destinations` reads which of those end one; `starts`,
  // the join's lines). Not a link: on a line an HTML block holds to GFM (a tag alone after a table
  // opens one, which takes the rows after) it's text, where a `</a>` or `<a` renders all the same.
  // A `</a>` to its `>`, each found once (they're in order: one looked for from each scanned to the
  // end again and again where none follows); a tag to its end, as CommonMark reads it (one it
  // doesn't read ends nothing: `rendersAsHtml`); a link to its `)`, or its label.
  const tabled = new Map<number, boolean>();
  const mark = (k: number, last: number, html = true) => {
    const b = Math.max(k, Math.min(last, t.length - 1));
    if (table(offset(k), offset(b))) tabled.set(k, html && lineAt(starts, k) === lineAt(starts, b));
  };
  let gt = -1;
  for (const k of closes) {
    if (gt < k) {
      gt = t.indexOf(">", k);
      if (gt < 0) gt = t.length;
    }
    mark(k, gt);
  }
  const tag = new RegExp(TAG.source, "y");
  for (const k of anchors) {
    tag.lastIndex = k;
    mark(k, tag.test(t) ? tag.lastIndex - 1 : k);
  }
  for (const k of rendered) mark(k, extent.get(k) ?? k, false);
  return { closes, anchors, links: rendered, tabled };
}

/**
 * Which of `ats` (offsets in `text`, each a `[` or an autolink's `<`) start a link commonmark.js
 * renders as an `<a>`: a token put before each, the link right after it in the parse, and in no
 * image (its description is alt text). Not one right after a `]`, a full reference's label, which
 * a token there would dissolve (`[Public][pub]`). Where the tokens change what it renders all the
 * same (one in a label, a pointy destination), none: an anchor's text then runs on past them all.
 */
function linksRendering(text: string, ats: number[]): Set<number> {
  const out = new Set<number>();
  const sorted = [...new Set(ats)].filter((at) => text[at - 1] !== "]").sort((x, y) => x - y);
  if (!sorted.length) return out;
  const nonce = nonceFor(text);
  let tokened = "";
  let from = 0;
  sorted.forEach((at, k) => {
    tokened += `${text.slice(from, at)}${nonce}${k}x`;
    from = at;
  });
  tokened += text.slice(from);
  const doc = new Parser().parse(tokened);
  if (new HtmlRenderer().render(doc).replace(new RegExp(`${nonce}\\d+x`, "g"), "") !== renderedOnce(text).html) return out;
  const token = new RegExp(`${nonce}(\\d+)x$`);
  const walker = doc.walker();
  let images = 0; // how many images hold the walk
  for (let e = walker.next(); e; e = walker.next()) {
    const n = e.node;
    if (n.type === "image") images += e.entering ? 1 : -1;
    if (!e.entering || n.type !== "link" || images > 0 || n.prev?.type !== "text") continue;
    const k = token.exec(n.prev.literal ?? "")?.[1];
    if (k !== undefined) out.add(sorted[Number(k)]!);
  }
  return out;
}

/**
 * The spans of `s` a browser reads as no element: comments (to `-->` or `--!>`), processing
 * instructions, declarations and CDATA (to the first `>`, as HTML ends them), and the text of
 * `script`, `style` and the other raw-text elements, to their end tag.
 */
function htmlTextSpans(s: string, rawTextOnly = false): [number, number][] {
  const out: [number, number][] = [];
  // Each end found from where it's looked for, and reused while the scan hasn't passed it (one
  // never found stays so): linear however many open (Codex: `--!>` looked for again each time).
  const found = new Map<string, number>();
  const find = (key: string, from: number, at: () => number) => {
    const seen = found.get(key);
    if (seen !== undefined && (seen < 0 || seen >= from)) return seen;
    const k = at();
    found.set(key, k);
    return k;
  };
  // Each opener, and each other whole tag, stepped over: its quoted values hold none (Codex,
  // round 12: `title="<script>"` opened a script's text to the end).
  const re = new RegExp(String.raw`<!--|<\?|<!\[CDATA\[|<![A-Za-z]|<(script|style|textarea|title|xmp|iframe|noembed|noframes|noscript|plaintext)(?=[\s/>])|${TAG.source}`, "gi");
  for (let m; (m = re.exec(s)); ) {
    if (m[0][1] !== "!" && m[0][1] !== "?" && !m[1]) continue; // a tag: past it, its values too
    if (rawTextOnly && !m[1]) continue;
    let end: number;
    if (m[0] === "<!--") {
      // `<!-->` and `<!--->` are whole comments.
      const a = find("-->", m.index + 2, () => s.indexOf("-->", m!.index + 2));
      const b = find("--!>", m.index + 4, () => s.indexOf("--!>", m!.index + 4));
      end = a < 0 && b < 0 ? s.length : b < 0 || (a >= 0 && a < b) ? a + 3 : b + 4;
    } else if (m[1]) {
      // Its end tag, a delimiter after its name (`</scripture>` ends no script: Codex), found in
      // the text itself, whatever its case: lower case can lengthen a text (`İ`: round 12).
      const name = m[1].toLowerCase();
      // Looked for past the whole opening tag: a quoted value may hold it (round 13).
      const whole = new RegExp(TAG.source, "y");
      whole.lastIndex = m.index;
      const from = whole.test(s) ? whole.lastIndex : m.index + m[0].length;
      const close = find(`</${name}`, from, () => {
        const end = new RegExp(`</${name}(?=[\\s/>])`, "gi");
        end.lastIndex = from;
        return end.exec(s)?.index ?? -1;
      });
      end = close < 0 ? s.length : close;
    } else {
      const gt = find(">", m.index + 2, () => s.indexOf(">", m!.index + 2));
      end = gt < 0 ? s.length : gt + 1;
    }
    out.push([m.index, end]);
    re.lastIndex = Math.max(end, m.index + 1);
  }
  return out;
}

/**
 * Which of `ats` (offsets of a `<` in `text`) CommonMark passes on as raw HTML: one on a line
 * of an HTML block, or one it reads as an inline tag in a paragraph or heading, by the token
 * put before it, occurrence by occurrence (Codex: the same tag in a code example and inline
 * were one by their text). In code, or escaped, it's text. Where the tokens change what
 * CommonMark renders, every one asked in a paragraph is read as a tag, and none as an end. Read
 * two ways:
 * - `loose`, for a tag's own lines: a token can only make more read as a tag (after a `\`; and
 *   none goes right after `](`, where one could make a link, which is counted as a tag), so it
 *   errs toward taking more.
 * - `strict` (of those), for one that ends something, an anchor's text or a raw-text element's:
 *   it errs the other way, toward the text running on. In a paragraph or heading, these may be
 *   text, and count as none: one after an odd run of `\` (escaped, as CommonMark reads it), or
 *   right after `](`, neither of which gets a token; one in an image in the tokened parse (in its
 *   alt text); one in brackets that pair
 *   (`linkTextStarts`, sure or not) after a `!` or a `]`, an image's description or a full
 *   reference's label, read so by its brackets because a token in a reference's label dissolves
 *   it (`![r</a>]`), as the first pass taking its definition does; and one in a processing
 *   instruction or CDATA past its first `>`, where a browser ends it. (In a link's text a tag
 *   renders.) And none at all where an image holds a tag with a `"`: it ends the image's `alt`,
 *   and a value it opens may run on past the image. Too few is safe: an anchor with no `strict`
 *   closer reads to the end (`destinations`).
 * - `held`, in a paragraph or heading, those in another tag's span (its value, say): no tag,
 *   but in an image's description, past a `"` in an earlier tag that ends its `alt`, one
 *   renders (`unclosingIn` counts a comment opened so); and those in a processing instruction or
 *   CDATA past its first `>`, or in a comment past a `--!>` (`bogus` too: a browser's comment ends
 *   there, and an anchor after it renders).
 * - `escaped` (of `loose`), in a paragraph or heading, those after an odd run of `\` in its text:
 *   outside every tag's span, with no comment, processing instruction, CDATA or declaration
 *   opened before it in its block (in CommonMark's raw HTML a `\` is a character, and a browser
 *   may end that sooner: `<!-- --!> \<a …>`). commonmark.js writes each `&lt;`, in an image's
 *   alt text too: text, never a tag.
 */
function rendersAsHtml(text: string, ats: number[]): { loose: Set<number>; strict: Set<number>; held: Set<number>; bogus: Set<number>; escaped: Set<number> } {
  const out = new Set<number>();
  const strict = new Set<number>();
  const held = new Set<number>();
  const bogus = new Set<number>();
  const escaped = new Set<number>();
  // (Where an image holds a tag with a `"`, none is `strict`: `renderedOnce`.)
  const answer = () => {
    if (strict.size && renderedOnce(text).broken) strict.clear();
    return { loose: out, strict, held, bogus, escaped };
  };
  const blocks = leafBlocks(text);
  const lineStarts = [0];
  for (let i = text.indexOf("\n"); i >= 0; i = text.indexOf("\n", i + 1)) lineStarts.push(i + 1);
  const inline: number[] = [];
  // An HTML block's comments and raw text hold no element (Codex: an unclosed anchor in a
  // comment took the rest of the page), and a paragraph's raw text none either (round 6: a
  // `<textarea>`'s; its comments its tokens tell). Read from the block's start, once per block.
  // And no tag is an element inside another's span, an attribute's value say (round 7:
  // `<div @click="…" title="<a href=…>">`, which CommonMark's tag pattern doesn't read whole).
  const texts = new Map<number, { starts: number[]; ends: number[] }>();
  const inText = (at: number, b: { span: [number, number] }, rawTextOnly: boolean) => {
    const from = lineStarts[b.span[0]]!;
    let spans = texts.get(from);
    if (!spans) {
      const s = text.slice(from, b.span[1] + 1 < lineStarts.length ? lineStarts[b.span[1] + 1] : text.length);
      const all = [...htmlTextSpans(s, rawTextOnly), ...tagsIn(s).map((tag): [number, number] => [tag.at, tag.end])].sort((x, y) => x[0] - y[0]);
      // Each span's start, and the farthest any span starting there or before ends: they may overlap.
      let farthest = 0;
      const ends = all.map(([, y]) => (farthest = Math.max(farthest, y)) + from);
      texts.set(from, (spans = { starts: all.map(([x]) => x + from), ends }));
    }
    // The last span starting before it, by binary search.
    let [lo, hi] = [0, spans.starts.length];
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (spans.starts[mid]! < at) lo = mid + 1;
      else hi = mid;
    }
    return lo > 0 && at < spans.ends[lo - 1]!;
  };
  // Where a block's first `<!` or `<?` stands: raw HTML other than a tag may start there.
  const raws = new Map<number, number>();
  const firstRaw = (b: { span: [number, number] }) => {
    const from = lineStarts[b.span[0]]!;
    let k = raws.get(from);
    if (k === undefined) {
      const s = text.slice(from, b.span[1] + 1 < lineStarts.length ? lineStarts[b.span[1] + 1] : text.length);
      const found = [s.indexOf("<!"), s.indexOf("<?")].filter((i) => i >= 0);
      raws.set(from, (k = found.length ? from + Math.min(...found) : Infinity));
    }
    return k;
  };
  // Right after `](`, past spaces, a block quote's markers and at most one line ending: a
  // destination's start. (Not `]:`: a definition's line is no paragraph's, so none there is
  // asked; a token after a failed one's, which may make it one, the render check below finds.) (Read back over its own run only, which no other `<`'s is:
  // linear in all.)
  const destination = (at: number) => {
    let k = at;
    while (text[k - 1] === " " || text[k - 1] === "\t" || text[k - 1] === ">") k--;
    if (text[k - 1] === "\n") k--;
    if (text[k - 1] === "\r") k--;
    while (text[k - 1] === " " || text[k - 1] === "\t") k--;
    return text[k - 2] === "]" && text[k - 1] === "(";
  };
  for (const at of new Set(ats)) {
    const b = blocks.get(lineAt(lineStarts, at));
    if (b?.type === "html_block") {
      if (!inText(at, b, false)) {
        out.add(at);
        strict.add(at);
      }
    } else if (b?.type === "paragraph" || b?.type === "heading") {
      // One right after `](` gets no token: a pointy destination it may be, which a token there
      // dissolves (`![x](</a >)`), or a plain one it makes (`[x](</a "…")` is no link, and
      // `[x](N</a "…")` one, its title over what follows). Nor one an odd run of `\` escapes,
      // which a token after the `\` would read as a tag, changing the render. Either may be a tag:
      // `loose`, never `strict`.
      if (destination(at)) out.add(at);
      else if (escapedAt(text, at)) {
        out.add(at);
        if (!inText(at, b, true) && at < firstRaw(b)) escaped.add(at);
      } else if (!inText(at, b, true)) inline.push(at);
      // In another tag's value (or a paragraph's raw text): no tag, but in an image's alt, past a
      // `"` in an earlier tag, it renders (`held`).
      else held.add(at);
    }
  }
  if (!inline.length) return answer();
  inline.sort((x, y) => x - y);
  const nonce = nonceFor(text);
  let tokened = "";
  let from = 0;
  inline.forEach((at, k) => {
    tokened += `${text.slice(from, at)}${nonce}${k}x`;
    from = at;
  });
  tokened += text.slice(from);
  const token = new RegExp(`${nonce}(\\d+)x$`);
  // How many of those pairs hold each offset, a prefix sum. (Not after an escaped `!`.)
  const pairs = new Int32Array(text.length + 1);
  const image = (o: number) => text[o - 1] === "!" && !escapedAt(text, o - 1);
  for (const [close, { open }] of linkTextStarts(text, false, text.split("\n"))) if (open >= 0 && (image(open) || text[open - 1] === "]")) {
    pairs[open + 1]! += 1;
    pairs[close]! -= 1;
  }
  for (let k = 1; k <= text.length; k++) pairs[k]! += pairs[k - 1]!;
  const doc = new Parser().parse(tokened);
  // The tokens must change nothing CommonMark reads (one dissolved a reference's label, or made a
  // failed definition, `[r]: </a "…"`, one, its title over a tag): rendered with them taken out,
  // the same as the text. Where they do, every one asked is `loose` and none `strict`.
  if (new HtmlRenderer().render(doc).replace(new RegExp(`${nonce}\\d+x`, "g"), "") !== renderedOnce(text).html) {
    for (const at of inline) out.add(at);
    return answer();
  }
  const walker = doc.walker();
  const tokens = new RegExp(`${nonce}(\\d+)x`, "g");
  let images = 0; // how many images hold the walk
  for (let e = walker.next(); e; e = walker.next()) {
    const n = e.node;
    if (n.type === "image") images += e.entering ? 1 : -1;
    if (!e.entering || n.type !== "html_inline") continue;
    // A processing instruction or CDATA CommonMark ends at `?>` or `]]>`, a browser at its first
    // `>` (a bogus comment); a comment at its `-->`, a browser at a `--!>` before that too: what
    // follows is markup, a comment's start or an anchor say (`held`, `bogus`).
    const literal = n.literal ?? "";
    const ends = literal.startsWith("<?") || literal.startsWith("<![CDATA[") ? literal.indexOf(">") : literal.startsWith("<!--") ? literal.indexOf("--!>", 4) : -1;
    if (ends >= 0)
      for (const m of literal.matchAll(tokens)) {
        if (m.index <= ends) continue;
        const at = inline[Number(m[1])]!;
        held.add(at);
        bogus.add(at);
      }
    if (n.prev?.type !== "text") continue;
    const k = token.exec(n.prev.literal ?? "")?.[1];
    if (k === undefined) continue;
    const at = inline[Number(k)]!;
    out.add(at);
    if (images === 0 && pairs[at] === 0) strict.add(at);
  }
  return answer();
}

/**
 * Where, in `t` (a join of `text`), nothing is sure any more: where `text` has an image whose alt
 * text holds a tag with a `"` (`renderedOnce`'s `broken`), the first `![` as written, escaped or in
 * code too; with none found there (a join of HTML block lines, say), the join's start. Otherwise
 * past its end.
 */
function breakoutIn(t: string, text: string): number {
  // (No image, quote or tag: none, unrendered.)
  if (!text.includes("![") || !text.includes('"') || !text.includes("<")) return Infinity;
  return renderedOnce(text).broken ? Math.max(0, t.indexOf("![")) : Infinity;
}

/**
 * `text` as commonmark.js renders it, and whether an image in it holds a tag with a `"` (`broken`:
 * it ends the image's `alt` value, and a value it opens may run on past the image, to a quote
 * anywhere after it, so no end in the text is sure). The last text's, again: each sweep pass asks
 * one text more than once.
 */
function renderedOnce(text: string): { html: string; broken: boolean } {
  if (lastRendered?.[0] !== text) {
    const doc = new Parser().parse(text);
    let [images, broken] = [0, false];
    const walker = doc.walker();
    for (let e = walker.next(); e && !broken; e = walker.next()) {
      if (e.node.type === "image") images += e.entering ? 1 : -1;
      else if (e.entering && images > 0 && e.node.type === "html_inline" && (e.node.literal ?? "").includes('"')) broken = true;
    }
    lastRendered = [text, { html: new HtmlRenderer().render(doc), broken }];
  }
  return lastRendered[1];
}
let lastRendered: [string, { html: string; broken: boolean }] | undefined;

/** The lines (CommonMark's, from 0) where a paragraph of `text` starts, past the definitions it began with. */
export function paragraphStarts(text: string): Set<number> {
  const out = new Set<number>();
  const walker = new Parser().parse(text).walker();
  for (let e = walker.next(); e; e = walker.next()) if (e.entering && e.node.type === "paragraph" && e.node.sourcepos) out.add(e.node.sourcepos[0][0] - 1);
  return out;
}

/** For each line of `text` (lines ending at `\n`), the CommonMark leaf block holding it: its lines, and its type. */
export function leafBlocks(text: string): Map<number, LeafBlock> {
  // The last text's, again: each sweep pass reads one text for each join, and more than once.
  if (lastBlocks?.[0] === text) return lastBlocks[1];
  const blocks = readBlocks(text);
  lastBlocks = [text, blocks];
  return blocks;
}
let lastBlocks: [string, Map<number, LeafBlock>] | undefined;

/**
 * A leaf block: its lines, its type, and the containers holding it, outermost first (each block
 * quote, list and list item, by an id unique in its text: the renderer's `<blockquote>`, `<ul>`
 * and `<li>`, which a block outside them doesn't share). `bare`: a tight list's paragraph, which
 * the renderer writes with no `<p>`.
 */
type LeafBlock = { span: [number, number]; type: string; containers: number[]; bare?: true };
// Each text's containers' lines, by id (`readBlocks`), beside its leaf blocks.
const CONTAINER_SPANS = new WeakMap<Map<number, LeafBlock>, [number, number][]>();

function readBlocks(text: string): Map<number, LeafBlock> {
  // CommonMark's lines end at a lone `\r` too; these end at `\n`: each of CommonMark's, here.
  const ours = [0];
  for (const m of text.matchAll(/\r\n?|\n/g)) ours.push(ours.at(-1)! + (m[0] === "\r" ? 0 : 1));
  const at = (line: number) => ours[Math.min(line, ours.length) - 1]!;
  const block = new Map<number, LeafBlock>();
  const spans: [number, number][] = [];
  const walker = new Parser().parse(text).walker();
  const open: number[] = []; // the containers the walk is in
  for (let e = walker.next(); e; e = walker.next()) {
    const n = e.node;
    const container = n.type === "block_quote" || n.type === "list" || n.type === "item";
    if (container && !e.entering) {
      open.pop();
      continue;
    }
    if (container) {
      // (One with no lines read holds none: `[0, -1]`.)
      spans.push(n.sourcepos ? [at(n.sourcepos[0][0]), at(n.sourcepos[1][0])] : [0, -1]);
      open.push(spans.length - 1);
    }
    if (!e.entering || !n.sourcepos || n.firstChild?.sourcepos) continue; // a leaf block's, not a container's (an empty one is one)
    const span: [number, number] = [at(n.sourcepos[0][0]), at(n.sourcepos[1][0])];
    const bare = n.type === "paragraph" && n.parent?.type === "item" && n.parent.parent?.listTight === true;
    const leaf: LeafBlock = { span, type: n.type, containers: [...open], ...(bare && { bare: true as const }) };
    for (let l = span[0]; l <= span[1]; l++) block.set(l, leaf);
  }
  CONTAINER_SPANS.set(block, spans);
  return block;
}

/** A label as CommonMark compares labels: runs of space one space, case folded as Unicode folds it (`ß` is `SS`: code review, round 2). */
export const normalLabel = (s: string) => s.replace(/[ \t\r\n]+/g, " ").trim().toLowerCase().toUpperCase();

/**
 * A destination as written, whether it's an HTML attribute's, the lines it spans, a
 * definition's label, and the line its title ends on. `holdsMany`: it runs into more than
 * `HELD` of the next openers of its kind; `dest` then stops there, and its lines fail closed.
 * `at`: a tag's, where it starts. `reach`: a link's whose text holds a tag after which its `</a>`
 * closes nothing (`KEEPS_A_OPEN`), the text's last line: after an `<object>`, a browser keeps the
 * anchor open to the end (`[Secret<object>](…)`, then `Tok7` on the next line, is its text).
 */
export type Destination = { dest: string; html: boolean; lines: [number, number]; label?: string; holdsMany?: boolean; labelLine?: number | "block"; title?: number; place?: Place; at?: number; reach?: number; cut?: true };

/**
 * Where a link's or definition's destination stands in the text (offsets, not the join's):
 * its `]`, the destination's start and end, the `[` that `]` pairs with (where it pairs; not
 * sure where `labelLine` is "block", and the pass in place then checks it with commonmark.js:
 * `inPlaceAt`), and an inline link's end, past its `)`, where a title and that `)` are read.
 */
export type Place = { bracket: number; start: number; end: number; open?: number; close?: number; inline: boolean };

/**
 * The URLs of `text`'s tags, as `destinations` reads them: in each join, a tag's lines from its
 * `<` to its `>`, an anchor's to its `</a>`, where it renders as HTML.
 */
export function tagDestinations(text: string): Destination[] {
  return /<[A-Za-z]/.test(text) ? destinations(text).filter((d) => d.html) : [];
}

/** The destinations of `text`'s links and definitions, each with its `place` (see `destinations`). */
export function linkReadings(text: string): (Destination & { place: Place })[] {
  return destinations(text, false).filter((d): d is Destination & { place: Place } => d.place !== undefined);
}

/**
 * How many of the next `](` or `]:` a destination is read through. Each opener's destination
 * is read up to the opener this many after it, so no stretch is read more than HELD + 1
 * times; one that runs into it fails closed unread, as a token past eight places a host
 * starts does.
 */
const HELD = 8;

/** Every destination in `text`, wherever one can stand (see `destinationLines`): with `tags` false, its links' and definitions' alone. */
function destinations(text: string, tags = true): Destination[] {
  const out: Destination[] = [];
  if (!text.includes("](") && !text.includes("]:") && (!tags || !/<[A-Za-z]/.test(text))) return out;
  const lineStarts = [0];
  for (let i = text.indexOf("\n"); i >= 0; i = text.indexOf("\n", i + 1)) lineStarts.push(i + 1);
  const lines = text.split("\n");
  // What a GFM renderer may read otherwise, around a pipe table (`gfmTableLines`): for anchors.
  const tables = tags ? gfmTableLines(text) : undefined;
  for (const { t, starts, raw, cuts } of joins(lines)) {
    if (raw && !tags) continue; // only tags are read there
    const span = (i: number, j: number): [number, number] => [lineAt(starts, i), lineAt(starts, Math.max(i, j - 1))];
    // An offset in the join, as one in the text.
    const offset = (k: number) => {
      const l = lineAt(starts, k);
      return lineStarts[l]! + cuts[l]! + (k - starts[l]!);
    };
    // Whether `t` holds, from `a` to `b`, a tag after which an anchor's `</a>` closes nothing
    // (`unclosingIn`), or elements it can't reach past (`nestingIn`): read once for the join, its
    // end tags asked as they render.
    const reading = readingOf(text, offset);
    const holdsUnclosing = unclosingIn(t, reading);
    // Whether an offset stands where a browser reads no tag, across blocks (`unrenderedIn`): in a
    // value or comment an HTML block leaves open (`<span title="`, a blank line, `</a>`, a blank
    // line, then `">`), what's there ends nothing. (`rendersAsHtml` reads each block from its start.)
    const valued = unrenderedIn(t, reading);
    const nests = nestingIn(t, reading, valued);
    // Where the leaf block holding an offset starts: a link's text can't start before it.
    let blocks: ReturnType<typeof leafBlocks> | undefined;
    const blockStart = (k: number) => {
      const b = (blocks ??= leafBlocks(text)).get(lineAt(starts, k));
      return b ? starts[b.span[0]]! : 0;
    };
    const last = lineAt(starts, Math.max(0, t.length - 1));
    // Where an image's alt text holds a tag with a `"` (`renderedOnce`'s `broken`), commonmark.js
    // writes it raw into the `alt` value, which the quote ends, and a value it opens may run on to
    // a quote anywhere after (`![<b c='" x='>](…)`): from the first image's `![` on, nothing is
    // sure. A hidden link or anchor whose `</a>` would come after it reads to the end, a link
    // there ends no anchor, and every URL attribute there is read wherever it stands
    // (`breakoutDestinations`), in another's value too.
    const breakAt = breakoutIn(t, text);
    for (const opener of raw ? [] : ["](", "]:"]) {
      const at: number[] = [];
      for (let i = t.indexOf(opener); i >= 0; i = t.indexOf(opener, i + 2)) at.push(i);
      const opens = opener === "](" && at.length ? linkTextStarts(t, false, lines) : undefined;
      // The last `[` before a definition's `]:`, found going forward (linear): its label.
      let open = -1;
      let scanned = 0;
      at.forEach((i, n) => {
        // Whole, even where it holds the next openers: `[v]:` over a line `[ref]:` is the
        // destination `[ref]:`, and `[x](a](b))` is `a](b)`. Read only up to the next, as it
        // was, the rest went unchecked.
        const limit = at[n + HELD + 1] ?? t.length;
        const [s, e, cut] = destinationAt(t, i + 2, limit, opener === "](");
        const holdsMany = cut && limit < t.length;
        if (opener === "]:") {
          // Not an escaped one: `[a\\[b]: …` is the label `a\\[b`. (CommonMark then says
          // whether it's a definition at all: `withLabels`.)
          for (; scanned < i; scanned++) if (t[scanned] === "[" && t[scanned - 1] !== "\\") open = scanned;
        }
        // A definition's label (CommonMark's at most 999 characters): what a reference to it
        // holds, which goes with it.
        const defines = opener === "]:" && open >= 0 && i - open <= 1000;
        const label = defines ? { label: t.slice(open + 1, i) } : {};
        // Where the link's text starts, if it's a link's: its label shows above (`textLine`). (A
        // definition's label lines go with its references: `labelLines`.)
        const o = opens?.get(i);
        const labelLine = o !== undefined ? { labelLine: !o.sure ? ("block" as const) : lineAt(starts, o.open) } : {};
        // And its title, which may stand on the lines after it (read past the next opener).
        const te = e > s && !holdsMany ? titleEnd(t, e, opener === "](") : e;
        const title = te > e ? { title: lineAt(starts, te - 1) } : {};
        if (!(e > s || holdsMany)) return;
        // An inline link's `)`: past its title, spaces and at most one line ending.
        let close: number | undefined;
        if (opener === "](" && !holdsMany) {
          let k = te;
          while (t[k] === " " || t[k] === "\t") k++;
          if (t[k] === "\r") k++;
          if (t[k] === "\n") k++;
          while (t[k] === " " || t[k] === "\t") k++;
          if (t[k] === ")") close = offset(k + 1);
        }
        const paired = opener === "](" ? (o && o.open >= 0 ? o.open : undefined) : defines ? open : undefined;
        const place: Place = { bracket: offset(i), start: offset(s), end: offset(e), inline: opener === "](", ...(paired !== undefined && { open: offset(paired) }), ...(close !== undefined && { close }) };
        // Its text, from its `[` (from the text's start where that isn't sure), holding a tag after
        // which its `</a>` closes nothing: it runs to the end. So does one holding elements its
        // `</a>` can't reach past, opened in its text: from its block's start where its `[` isn't sure.
        const from = o?.sure ? paired : undefined;
        const reach = opener === "](" && (i > breakAt || holdsUnclosing(from ?? 0, i) || (!nests.never && nests(from ?? blockStart(i), i))) ? { reach: last } : {};
        out.push({ dest: t.slice(s, e), html: false, lines: span(i, e), ...label, ...(holdsMany && { holdsMany }), ...labelLine, ...title, place, ...reach });
      });
    }
    // An anchor's text, to its `</a>`, is its label, and may stand lines below its tag (a
    // browser reads a tag across blocks: `<a href="…"`, a blank line, `<p>`, a blank line, then
    // `>Secret</a>`). With none, a browser links the rest. And a tag still open at the end of the
    // markdown may not be once rendered: a block's `</p>`, or the next block's tag, closes it
    // (`<img alt='Secret`, a comment block, then `' src='…'` in a paragraph). Each only where it
    // renders as HTML (`rendersAsHtml`): in code it's text, and its "text" no label (Codex: an
    // unclosed one in a code example took the rest of the page).
    if (!tags) continue;
    let ends: ReturnType<typeof anchorEnds> | undefined;
    const after = (list: number[], k: number) => list[firstAtOrAfter(list, k)];
    // To its `</a>`: where it's known which render (`known`), the first that closes it to a browser
    // (`closersRendering`'s strict reading: not one in code, an image's description, a value, or
    // escaped, say). With none sure, it's never closed, and a browser links the rest of the page:
    // read to its end (the owner's decision, 2026-11-30; it was a known gap, only its tag going,
    // since every closer the sweep then misread took the rest: Codex, rounds 1-4). Read to the last
    // that only may close it, it left the text after that one where none did (review, round 5: an
    // image's alt `</a>`, then an escaped one). Or, before it, where the next link or anchor that
    // renders starts (`strict`: not an escaped `\<a`; a link where commonmark.js renders one),
    // which a browser closes it at. One whose tag is text (`asText`: an escaped `\<a` in a
    // paragraph's text) and that nothing surely closes reads to its first `</a>` as written, as
    // before, or with none takes its tag alone.
    const trimmed = new Map<number, number>();
    // Whether the join holds a `</a>` at all (`unsure` asks of none without one).
    const anyClose = /<\/a(?=[\s/>])/i.test(t);
    // The `</a>`s and the anchors that end one, each in order, once asked.
    let rendering: { closes: number[]; anchors: number[] } | undefined;
    const read = tagsIn(t);
    // And on a table paragraph's lines, an anchor CommonMark reads as a tag where it stands but these
    // as in another's span (a value): GFM reads the lines before the table apart, where that one may
    // not be whole (`<span title="<a href=…>`, then the header row), and the anchor renders.
    if (tables) {
      const starting = new Set(read.map((tag) => tag.at));
      const whole = new RegExp(TAG.source, "y");
      for (const m of t.matchAll(/<a(?=[\t\n\f\r />])/gi)) {
        whole.lastIndex = m.index;
        if (starting.has(m.index) || !tables.around(offset(m.index), offset(m.index)) || !whole.test(t)) continue;
        read.push({ at: m.index, end: whole.lastIndex, name: "a", attributes: attributesOf(t.slice(m.index, whole.lastIndex)) });
        starting.add(m.index);
      }
      // And past a line after a table that isn't a plain row (`tail`), where GitHub may open an HTML
      // block and pass it on raw, each `<a` nothing above started (CommonMark's pattern refuses it
      // where it stands, `q<r` being an attribute's name to a browser; or it's in another tag's span
      // as these read it, a span a browser may not be in there): an anchor, its tag read as a
      // browser reads one from there, to the next such `<a` at most, each stretch once. One whose
      // tag runs past that (`<a q<r title="<a z='" href=…>`, read from the next none) may hold an
      // href no reading sees: its lines fail closed where the reader has a page hidden (`cut`).
      const unread: number[] = [];
      for (const m of t.matchAll(/<a(?=[\t\n\f\r />])/gi)) if (!starting.has(m.index) && tables.tail(offset(m.index), offset(m.index))) unread.push(m.index);
      unread.forEach((at, i) => {
        const tag = browserTag(t.slice(at, unread[i + 1] ?? t.length), 0);
        read.push({ at, end: at + tag.end, name: tag.name, attributes: tag.attributes, ...(tag.open && { open: true as const }) });
        starting.add(at);
        if (tag.open && unread[i + 1] !== undefined) out.push({ dest: "", html: true, lines: [lineAt(starts, at), last], at: offset(at), cut: true });
      });
      // And past that line, an anchor whose tag these read over a blank line fails closed too
      // (`cut`): there GitHub's HTML block ends, and what follows may be text it escapes, where a
      // quote these read as closing a value is `&quot;` to a browser, which reads the value on
      // (`<a title="x`, a blank line, `y " z`, then `" href=…>`).
      const blank = new Int32Array(starts.length + 1);
      starts.forEach((at, l) => {
        let k = at;
        while (t[k] === " " || t[k] === "\t") k++;
        blank[l + 1] = blank[l]! + (t[k] === "\n" || k >= t.length ? 1 : 0);
      });
      for (const tag of read) {
        if (tag.name !== "a" || !tables.tail(offset(tag.at), offset(tag.at))) continue;
        const [a, b] = [lineAt(starts, tag.at), lineAt(starts, Math.max(tag.at, tag.end - 1))];
        if (blank[b + 1]! - blank[a + 1]! > 0) out.push({ dest: "", html: true, lines: [a, last], at: offset(tag.at), cut: true });
      }
    }
    // The links that may end an anchor, outside any tag's span.
    let links: number[] | undefined;
    // Of `list` (what may end an anchor, in order), the first after the anchor's tag that does.
    // One that touches a GFM table's lines (`anchorEnds`' `tabled`) ends nothing (a cell's marker
    // hides the anchor from it, or GFM reads it as none), but a `</a>` or `<a` wholly on the line the
    // tag ends on, after it with nothing between that could open what holds it (`heldBetween`). GFM
    // reads that tag whole in one block, or as no tag (no anchor, then); and in that block, past
    // plain text, the end renders too, raw, whatever the block (whatever commonmark.js reads the tag
    // as: a construct holding it there closes before the end, past plain text, or holds the end too):
    // a cell's end would end the anchor at the latest, and the line goes whole. (Past a lazy line,
    // GitHub's paragraph may run past commonmark.js's, and a backtick pair there only; in an HTML
    // block, `<?` is a comment to a browser, to its `>`.) Each list split once.
    const split = new WeakMap<number[], { clear: number[]; own: number[] }>();
    const ending = (list: number[], tag: Tag) => {
      const tabled = ends?.tabled;
      if (!tabled) return after(list, tag.end);
      let parts = split.get(list);
      if (!parts) split.set(list, (parts = { clear: list.filter((k) => !tabled.has(k)), own: list.filter((k) => tabled.get(k) === true) }));
      const clear = after(parts.clear, tag.end);
      // (One on the tag's last line touches the table's lines, as the tag then does: none there is clear.)
      const mine = after(parts.own, tag.end);
      return mine !== undefined && mine < (starts[lineAt(starts, tag.end - 1) + 1] ?? t.length) && !heldBetween(tag.end, mine) ? mine : clear;
    };
    // Whether `t` from `a` to `b` holds what could open, in a block GFM reads otherwise, what holds an
    // end after it (`ending`): a code span's backtick, or a tag's or comment's `<`. (An image's `![`
    // there pairs for `rendersAsHtml` already, which then reads its `</a>` as none.) A prefix sum.
    let holderSums: Int32Array | undefined;
    const heldBetween = (a: number, b: number) => {
      if (!holderSums) {
        holderSums = new Int32Array(t.length + 1);
        for (let k = 0; k < t.length; k++) holderSums[k + 1] = holderSums[k]! + (t[k] === "`" || t[k] === "<" ? 1 : 0);
      }
      return holderSums[b]! - holderSums[a]! > 0;
    };
    // Where its text ends, and what ends it stands (a `</a>`, a link or anchor: where a browser
    // has the elements open that may keep it open, `ownBlocks`).
    const endOf = (tag: Tag, known?: typeof rendering, asText = false): [number, number] => {
      ends ??= anchorEnds(t, text, offset, tables, starts);
      const first = ending(ends.closes, tag);
      // (The probe for its extent, with none known, asks none: Codex, round 5, it scanned them all.)
      const close = known ? (ending(known.closes, tag) ?? (asText ? after(ends.closes, tag.end) : undefined)) : first;
      if (close === undefined && asText) return [tag.end, tag.end];
      const anchor = known ? ending(known.anchors, tag) : undefined;
      // (A link in a tag's span is none: a value an HTML block leaves open holds its `<a`.)
      links ??= ends.links.filter((k) => !valued(k));
      const at = Math.min(close ?? t.length, ending(links, tag) ?? t.length, anchor ?? t.length);
      if (at >= breakAt) return [t.length, t.length]; // past an image's alt that breaks out, nothing is sure
      if (at === close) return [close + 3, close];
      if (at === t.length) return [t.length, t.length]; // never closed: the rest of the page
      // Not the blank lines before it: where they start, found once for each closer (Codex,
      // round 9: each anchor before it read them again).
      let back = trimmed.get(at);
      if (back === undefined) {
        for (back = at; back > 0 && /\s/.test(t[back - 1]!); back--);
        trimmed.set(at, back);
      }
      return [Math.max(back, tag.end), at];
    };
    const anchorEnd = (tag: Tag, known?: typeof rendering, asText = false) => endOf(tag, known, asText)[0];
    // Those whose lines it depends on: an anchor whose text may run past its tag's lines (and,
    // then, every anchor, each a closer where it renders), an open tag.
    const spans = (tag: Tag) => lineAt(starts, anchorEnd(tag)) !== lineAt(starts, Math.max(tag.at, tag.end - 1));
    // Only a tag with a URL to read matters (a page cut off mid-tag ends in one with none).
    const urls = (tag: Tag) => tag.attributes.some(([name]) => URL_ATTRIBUTES.has(name) || (name === "content" && tag.name === "meta"));
    // Whether an anchor's text, from its tag to `end`, keeps it open past its `</a>`: a tag in it
    // (`unclosingIn`, `nestingIn`, with the renderer's own blocks it opens, `ownBlocks`), or a
    // `<svg>` or `<math>` before it, anywhere, still open (`inForeign`).
    const runsOn = (tag: Tag, [end, at]: [number, number]) => holdsUnclosing(tag.end, end) || nests(tag.end, end, ownBlocks(tag, end, at)) || inForeign(tag);
    // The special elements the renderer opens between an anchor's tag and `end`, which a browser
    // counts as it counts the page's own (`nestingIn`): each block quote, list and item holding
    // `end`'s block but not the tag's, and that block's `<p>` or `<hN>` (`<div>`, `<a href=…>Tok6`,
    // a blank line, then `> > > > > > > > x </a>`: the anchor stays open). One in an HTML block has
    // no `</p>` to close it; one in a paragraph may outlive its `</p>` too (a `<div>` before it
    // closed the `<p>`, or a `<button>` after it stands in the way), so every anchor counts them.
    // (Where its `</p>` did close it, the text after rebuilds it inside what's open there: that only
    // reads more as open.)
    // And each container, paragraph or heading opened after its tag's line, before `end`'s, that
    // holds a start of a special element of the page's own: one in it can stand between the
    // renderer's end tag and its element, which a browser then keeps open (`- <ul>`: the
    // renderer's `</li>` can't reach past the page's `<ul>`, and its `</ul>` closes that, leaving
    // its own `<ul>` and `<li>`; `x <button>`: its `</p>` can't reach past the button).
    const ownBlocks = (tag: Tag, end: number, at: number) => {
      if (end >= t.length) return 0;
      const all = (blocks ??= leafBlocks(text));
      // Where what ends it stands, not where its text ends: that's read back past blank lines,
      // and a block quote's markers, into the anchor's own block.
      const [a, b] = [lineAt(starts, tag.at), lineAt(starts, Math.max(tag.at, at))];
      const [from, to] = [all.get(a), all.get(b)];
      if (!from || !to || from === to) return 0;
      // How many containers they share: a root-first path each, so sharing one at a depth means
      // sharing all above it. By binary search (walked level by level for each anchor, a page of
      // anchors in deep block quotes was quadratic).
      let [shared, past] = [0, Math.min(from.containers.length, to.containers.length)];
      while (shared < past) {
        const mid = (shared + past + 1) >> 1;
        if (from.containers[mid - 1] === to.containers[mid - 1]) shared = mid;
        else past = mid - 1;
      }
      if (!holding) {
        // Lines holding a special start, a prefix sum; then each container holding one, and each
        // paragraph or heading (its `</p>` can't reach its `<p>` past a `<button>`), by its first line.
        const lines = new Int32Array(starts.length + 1);
        for (const m of t.matchAll(SPECIAL_START)) lines[lineAt(starts, m.index) + 1]! += 1;
        for (let l = 1; l <= starts.length; l++) lines[l]! += lines[l - 1]!;
        const holds = ([s, e]: [number, number]) => lines[Math.min(e + 1, starts.length)]! - lines[s]! > 0;
        holding = new Int32Array(starts.length + 1);
        for (const span of CONTAINER_SPANS.get(all) ?? []) if (holds(span)) holding[span[0] + 1]! += 1;
        for (const leaf of new Set(all.values())) if (writesP(leaf) && holds(leaf.span)) holding[leaf.span[0] + 1]! += 1;
        for (let l = 1; l <= starts.length; l++) holding[l]! += holding[l - 1]!;
      }
      return to.containers.length - shared + (writesP(to) ? 1 : 0) + holding[b]! - holding[a + 1]!;
    };
    let holding: Int32Array | undefined;
    // A leaf block the renderer opens with a special element: a paragraph's `<p>` (not a tight
    // list's, which has none) or a heading's `<hN>`.
    const writesP = (leaf: LeafBlock) => (leaf.type === "paragraph" && !leaf.bare) || leaf.type === "heading";
    // Inside `<svg>` or `<math>` an `<a>` is foreign: a link or anchor after it nests in it, and its
    // `</a>` closes the innermost, so it ends at neither (`Use <svg><a href=…>Tok6`, a link, then
    // `Tok7</a>`). One after a start of either, as written, that no end tag of it closes before
    // it reads to the end, wherever that start stands: a paragraph's `<p>` breaks out of it, but a
    // tight list's writes none, nor do HTML blocks (review, rounds 5 and 7). A self-closing one
    // (`<svg/>`) opens nothing. Each counted apart, and closed only by its own end tag where one
    // surely renders (`strict`, outside any span: not an escaped `\</svg>`, nor one in a value; a
    // `</math>` in an `<svg>` ends nothing).
    let foreign: { at: number[]; open: number[] } | undefined;
    const inForeign = (tag: Tag) => {
      if (!foreign) {
        foreign = { at: [], open: [] };
        const found = [...t.matchAll(/<(\/?)(svg|math)(?=[\t\n\f\r />])/gi)];
        const closing = found.filter((m) => m[1]).map((m) => m.index);
        const sure = closing.length ? reading.renders(closing).strict : new Set<number>();
        const depth = new Map([["svg", 0], ["math", 0]]);
        let past = 0;
        for (const m of found) {
          if (m.index < past) continue; // in the tag read last
          const name = m[2]!.toLowerCase();
          if (m[1]) {
            if (sure.has(m.index) && !valued(m.index)) depth.set(name, Math.max(0, depth.get(name)! - 1));
          } else {
            const read = browserTag(t, m.index);
            past = read.end;
            if (t[read.end - 2] !== "/") depth.set(name, depth.get(name)! + 1);
          }
          foreign.at.push(m.index);
          foreign.open.push(depth.get("svg")! + depth.get("math")!);
        }
      }
      const i = firstAtOrAfter(foreign.at, tag.at) - 1;
      return i >= 0 && foreign.open[i]! > 0;
    };
    // (And an anchor whose text keeps it open past its `</a>`, as far as the text goes.)
    const keptOpen = (tag: Tag) => tag.name === "a" && runsOn(tag, endOf(tag));
    // And one whose `</a>` on its line may close nothing (`closersRendering`): one not written as
    // CommonMark's end tag, or after something that could hold it: a code span's backtick, a
    // comment's or a tag's `<`, an escape, or a bracket, an image's (its description, or past its
    // `]` its destination or title, where the anchor itself may stand in its description: a `"` in
    // an earlier tag there ends the `alt` value, and the anchor renders). (The sweep reads each
    // lone `\r` as a line's end.) Each counted once for the join, a prefix sum; each closer's form
    // read once.
    let holders: Int32Array | undefined;
    const plain = new Map<number, boolean>();
    const unsure = (tag: Tag) => {
      if (tag.name !== "a" || !anyClose) return false;
      ends ??= anchorEnds(t, text, offset, tables, starts);
      const close = after(ends.closes, tag.end);
      links ??= ends.links.filter((k) => !valued(k));
      const link = after(links, tag.end);
      if (close === undefined || (link !== undefined && link < close)) return false;
      if (!holders) {
        holders = new Int32Array(t.length + 1);
        for (let k = 0; k < t.length; k++) {
          const c = t.charCodeAt(k);
          holders[k + 1] = holders[k]! + (c === 96 || c === 60 || c === 92 || c === 91 || c === 93 ? 1 : 0); // ` < \ [ ]
        }
      }
      if (!plain.has(close)) plain.set(close, plainAEnd(t, close));
      return !plain.get(close) || holders[close]! - holders[tag.end]! > 0;
    };
    // And an anchor on a line of a table's paragraph (`gfmTableLines`' `around`), which may render
    // to GFM where commonmark.js reads it as code or in a comment (one it pairs or ends in the
    // table's lines, which GFM reads apart): it renders, its text read to what surely ends it.
    // (Asked, so its tag isn't taken as sure; kept as defense: one not asked otherwise ends where
    // nothing between could hold what ends it, which renders wherever the tag does, and no input
    // found reads differently, nor does any test fail without it.)
    const gfmRenders = (tag: Tag) => tag.name === "a" && tables?.around(offset(tag.at), offset(Math.max(tag.at, tag.end - 1))) === true;
    const asked = read.filter((tag) => (tag.open || (tag.name === "a" && (gfmRenders(tag) || spans(tag) || keptOpen(tag) || unsure(tag)))) && urls(tag));
    const anchors = asked.some((tag) => tag.name === "a");
    const asks = anchors ? [...asked, ...read.filter((tag) => tag.name === "a")] : asked;
    // With an anchor asked, every `</a>` too: which close one.
    const found = anchors ? (ends ??= anchorEnds(t, text, offset, tables, starts)) : undefined;
    const closers = found?.closes ?? [];
    const closerAts = closers.map(offset);
    const answer = asks.length ? rendersAsHtml(text, [...asks.map((tag) => offset(tag.at)), ...closerAts]) : undefined;
    // A tag's own reading (`loose`; an anchor's past a processing instruction's or CDATA's first
    // `>` too, `bogus`, where a browser reads it), and what ends an anchor (`strict`).
    const renders = answer?.loose ?? new Set<number>();
    if (found && answer) {
      // Not one in a tag's span (`valued`).
      const closing = closersRendering(text, closerAts, answer.strict);
      rendering = {
        closes: closers.filter((k) => closing.has(offset(k)) && !valued(k)),
        // (A browser's `<a`, its name then a space as HTML reads spaces, `/` or `>`; not in a value.)
        anchors: found.anchors.filter((k) => /^<a[\t\n\f\r />]/i.test(t.slice(k, k + 3)) && answer.strict.has(offset(k)) && !valued(k)),
      };
    }
    // An anchor whose tag is text: an escaped `\<a` in a paragraph's text, where no image's alt
    // lets a value render (`rendersAsHtml`'s `escaped`). (That last, and `escaped`'s "outside every
    // tag's span", are kept as defense: no input found needs either, since commonmark.js writes
    // escaped text `&lt;` even in a broken alt, and no test fails without them.)
    // Nor past a line after a table that isn't a plain row (`gfmTableLines`' `tail`): GitHub may read
    // it in an HTML block there, raw, where `\<a` is a `\` and an anchor.
    const asText = (tag: Tag) => breakAt === Infinity && answer?.escaped.has(offset(tag.at)) === true && !tables?.tail(offset(tag.at), offset(tag.at));
    for (const tag of read) {
      const rendered = renders.has(offset(tag.at)) || (tag.name === "a" && answer?.bogus.has(offset(tag.at)) === true) || gfmRenders(tag);
      if (tag.open && !rendered) continue; // in code, or escaped: no tag at all
      // Once per tag, however many URLs it holds (Codex, round 6: a `ping` list asked again for each).
      let lines: [number, number] | undefined;
      for (const [name, value] of tag.attributes) {
        // A refresh's `content` navigates: `0; url=…`.
        const refresh = name === "content" && tag.name === "meta" ? REFRESH.exec(value) : null;
        if (!refresh && !URL_ATTRIBUTES.has(name)) continue;
        // An anchor to its end, or the text's where its text holds a tag its `</a>` doesn't
        // close: read once per tag, however many URL attributes it has.
        if (!lines) {
          const [end, at] = tag.name === "a" && rendered ? endOf(tag, rendering, asText(tag)) : [tag.end, tag.end];
          lines = span(tag.at, tag.name === "a" && rendered && runsOn(tag, [end, at]) ? t.length : end);
        }
        for (const u of refresh ? [refresh[1]!] : urlsIn(name, value)) out.push({ dest: u, html: true, lines, at: offset(tag.at) });
      }
    }
    // (From the breakout's line: the tag holding one may start anywhere after it, its title above.)
    if (breakAt < t.length)
      for (const [k, name, value] of breakoutDestinations(t, breakAt)) {
        if (name === "srcdoc") continue; // a document, read by `srcdocLines`
        const refresh = name === "content" ? REFRESH.exec(value) : null;
        if (name === "content" && !refresh) continue;
        for (const u of refresh ? [refresh[1]!] : urlsIn(name, value)) out.push({ dest: u, html: true, lines: [lineAt(starts, breakAt), last], at: offset(k) });
      }
  }
  return out;
}

/**
 * Past `from` in `t` (where an image's alt text breaks out), each URL attribute as written,
 * wherever it stands (in another tag's value or a comment too, at any depth): where it starts,
 * its name, and its value, quoted to its quote, or bare to a space, a `>` or the next one's name;
 * and a bare one's whole run to a space or `>` too, once (`href=/kb/data=x/s.md` holds the name
 * `data`, and a browser follows the whole). Quoted values of a kind don't overlap (one holds no
 * quote of its kind), bare ones end at the next name, and each run is read once: linear.
 */
function breakoutDestinations(t: string, from: number): [number, string, string][] {
  const out: [number, string, string][] = [];
  const found = [...t.slice(from).matchAll(URL_ATTRIBUTE)].map((m): [number, number, string] => [from + m.index, from + m.index + m[0].length, m[1]!.toLowerCase()]);
  const bare = (c: string) => !/[\t\n\f\r >]/.test(c);
  let run = -1; // where the last bare run read whole ends
  found.forEach(([k, v, name], n) => {
    const q = t[v];
    if (q === '"' || q === "'") {
      const close = t.indexOf(q, v + 1);
      out.push([k, name, t.slice(v + 1, close < 0 ? t.length : close)]);
      return;
    }
    let e = v;
    const next = found[n + 1]?.[0] ?? t.length;
    while (e < next && bare(t[e]!)) e++;
    out.push([k, name, t.slice(v, e)]);
    // The whole run, where it goes on past the next name and isn't read already.
    if (e === next && e < t.length && bare(t[e]!) && v >= run) {
      for (run = e; run < t.length && bare(t[run]!); run++);
      out.push([k, name, t.slice(v, run)]);
    }
  });
  return out;
}

/** The `<base href>`s in `text`, as written: each moves what a relative URL resolves against. */
function basesIn(text: string): string[] {
  if (!/<base/i.test(text)) return [];
  const out = new Set<string>();
  for (const { t } of joins(text.split("\n"))) for (const tag of tagsIn(t)) if (tag.name === "base" && !tag.open) for (const [name, value] of tag.attributes) if (name === "href") out.add(value);
  return [...out];
}

// Where a repo page sits, as a URL: what a `<base href>` is resolved against.
const PAGE_ORIGIN = "https://page.invalid";

/**
 * `dest` as a browser resolves it with `base` (an attribute's value, as written) in force,
 * on page `from`: a path in the repo as `/path`, or a URL elsewhere; undefined if it isn't
 * one. Parsed by the platform's URL parser, as a browser parses it.
 */
function againstBase(base: string, dest: string, html: boolean, from: string): string | undefined {
  const plain = (s: string, escapes: boolean) => decodeText(s.trim(), escapes);
  let d = dest.trim();
  if (!html && d.startsWith("<") && d.endsWith(">")) d = d.slice(1, -1);
  try {
    const at = new URL(plain(d, !html), new URL(plain(base, false), new URL(from, `${PAGE_ORIGIN}/`)));
    return at.origin === PAGE_ORIGIN ? at.pathname : at.href;
  } catch {
    return undefined;
  }
}

/**
 * For each line inside a raw HTML block, the block's first line's container markers (a
 * later line is read past them, as written); undefined elsewhere.
 * The starts and ends are CommonMark's (4.6), except that a lone tag (kind 7) is taken to
 * start one even where it can't interrupt a paragraph: that only reads more as written.
 */
function htmlBlockPrefixes(lines: string[]): (string | undefined)[] {
  const out: (string | undefined)[] = [];
  let end: RegExp | undefined; // the open block's end, or /^$/ for "a blank line"
  let prefix = "";
  for (const l of lines) {
    if (end) {
      // Inside, only the block's own container markers are markers: the rest is HTML (a
      // `> ` is no blank line there). A line that leaves the container ends the block.
      const inside = l.startsWith(prefix) ? l.slice(prefix.length) : !prefix.includes(">") && /^[ \t]*$/.test(l.slice(0, prefix.length)) ? l.slice(prefix.length) : undefined;
      if (inside === undefined || (end.source === "^$" && !inside.trim())) end = undefined;
      else {
        out.push(prefix);
        if (end.source !== "^$" && end.test(inside)) end = undefined;
        continue;
      }
    }
    const p = CONTAINER.exec(l)![0];
    const content = l.slice(p.length);
    const kind = HTML_BLOCK_STARTS.find(([start]) => start.test(content));
    out.push(kind ? p : undefined);
    if (!kind) continue;
    prefix = p;
    end = kind[1].source !== "^$" && kind[1].test(content) ? undefined : kind[1];
  }
  return out;
}

const BLOCK_TAGS =
  "address|article|aside|base|basefont|blockquote|body|caption|center|col|colgroup|dd|details|dialog|dir|div|dl|dt|fieldset|figcaption|figure|footer|form|frame|frameset|h[1-6]|head|header|hr|html|iframe|legend|li|link|main|menu|menuitem|nav|noframes|ol|optgroup|option|p|param|search|section|summary|table|tbody|td|tfoot|th|thead|title|tr|track|ul";
// Each kind of raw HTML block: how it starts, on a line past its container markers, and
// how it ends (on the line that holds the end, or, for /^$/, before a blank line).
const HTML_BLOCK_STARTS: [RegExp, RegExp][] = [
  [/^ {0,3}<(?:script|pre|style|textarea)(?:\s|>|$)/i, /<\/(?:script|pre|style|textarea)>/i],
  [/^ {0,3}<!--/, /-->/],
  [/^ {0,3}<\?/, /\?>/],
  [/^ {0,3}<![A-Za-z]/, />/],
  [/^ {0,3}<!\[CDATA\[/, /\]\]>/],
  [new RegExp(`^ {0,3}<\\/?(?:${BLOCK_TAGS})(?:\\s|\\/?>|$)`, "i"), /^$/],
  [/^ {0,3}(?:<[A-Za-z][A-Za-z0-9-]*(?:\s+[A-Za-z_:][A-Za-z0-9_.:-]*(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'=<>`]+))?)*\s*\/?>|<\/[A-Za-z][A-Za-z0-9-]*\s*>)\s*$/, /^$/],
];

/**
 * The text joined as HTML reads a value broken across lines: with each line's container
 * markers dropped, as CommonMark drops them in a paragraph; and, when there's a raw HTML
 * block, again with its lines as written past its first line's markers (`raw`), where the
 * next line's quote marker or indent is part of the value (`<img …>`, then `> <a
 * href="../x`, then `> y.md">`). Not as written elsewhere: in a paragraph that reading
 * makes a path that is no page, and that fails closed.
 */
function joins(lines: string[]): { t: string; starts: number[]; raw: boolean; cuts: number[] }[] {
  const block = htmlBlockPrefixes(lines);
  return (block.some((p) => p !== undefined) ? [false, true] : [false]).map((raw) => {
    const starts: number[] = [];
    const cuts: number[] = []; // how much of each line's start the join leaves out
    let t = "";
    for (const [i, l] of lines.entries()) {
      starts.push(t.length);
      const p = raw ? block[i] : undefined;
      const cut = p === undefined ? CONTAINER.exec(l)![0].length : l.startsWith(p) ? p.length : /^[ \t]*$/.test(p) ? Math.min(p.length, /^[ \t]*/.exec(l)![0].length) : 0;
      cuts.push(cut);
      t += `${l.slice(cut)}\n`;
    }
    return { t, starts, raw, cuts };
  });
}

/**
 * The lines of `text` holding an iframe whose `srcdoc` (decoded) `names`: a document a
 * browser shows in its own right, so each sweep reads it as one (merge gate, PR 13: a
 * path split by markup in it showed whole there, and the rendered view drops the tag).
 */
function srcdocLines(text: string, depth: number, names: (doc: string) => boolean): Set<number> {
  const marked = new Set<number>();
  if (!/srcdoc/i.test(text)) return marked;
  // Each document once, however many readings find its tag (both tag readers, both joins).
  const docs = new Map<string, [number, number][]>();
  for (const { t, starts } of joins(text.split("\n"))) {
    for (const tag of tagsIn(t)) {
      if (tag.open) continue;
      for (const [name, value] of tag.attributes) {
        if (name !== "srcdoc") continue;
        const doc = decoded(value);
        if (!docs.has(doc)) docs.set(doc, []);
        docs.get(doc)!.push([lineAt(starts, tag.at), lineAt(starts, tag.end - 1)]);
      }
    }
    // And past an image whose alt text breaks out (`breakoutIn`), each `srcdoc` as written, at any
    // depth (in another tag's value, which may render there), its lines to the end.
    const breakAt = breakoutIn(t, text);
    if (breakAt < t.length)
      for (const [, name, value] of breakoutDestinations(t, breakAt)) {
        if (name !== "srcdoc") continue;
        const doc = decoded(value);
        if (!docs.has(doc)) docs.set(doc, []);
        docs.get(doc)!.push([lineAt(starts, breakAt), starts.length - 1]);
      }
  }
  // Nested deeper than any page does, it fails closed: each level reads its document
  // again (merge gate, PR 13).
  for (const [doc, spans] of docs) if (depth >= SRCDOC_DEPTH || names(doc)) for (const [a, b] of spans) for (let l = a; l <= b; l++) marked.add(l);
  return marked;
}

const SRCDOC_DEPTH = 3;

/** The line holding offset `k`, given each line's start. */
function lineAt(starts: number[], k: number): number {
  let lo = 0;
  let hi = starts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (starts[mid]! <= k) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

/**
 * For each `]` in `t` that closes a `[`, where that `[` stands: brackets matched as they nest,
 * escapes aside, and none across a blank line. Not `sure` where CommonMark may pair them
 * otherwise, as it reads code spans, raw HTML, autolinks and a link's destination and title
 * before brackets: after a backtick or `<` since the paragraph's start, or for a `[` in an
 * inline link's destination or title (`![a](x "[(") b]`), read as `destinations` reads them
 * (`destinationAt`, `titleEnd`), to the `)` after them, or with none read, to the paragraph's
 * end. (Counted, parentheses misread a title: self-review, round 2.) A `]` that closes
 * nothing, with a `[` before it in its paragraph, is one too (`open` -1: `[a ![b](x "]") c]`);
 * with none before it, it has none. With `overTags`, a whole tag (as CommonMark reads one) is
 * stepped over, its brackets with it: it holds none after it.
 * A paragraph ends at a blank line of `lines` (the text's, `t`'s line for line, where `t` is a
 * join; not read with `overTags`, which steps over lines): quote markers, each indented three
 * spaces at most, and spaces alone. Read in the join, `    >` was blank, and it goes on with
 * the paragraph (self-review).
 */
function linkTextStarts(t: string, overTags = false, lines?: string[]): Map<number, { open: number; sure: boolean }> {
  const out = new Map<number, { open: number; sure: boolean }>();
  let open: { at: number; inside: boolean }[] = [];
  let [held, any] = [false, false];
  // Where the destinations and titles of the inline links read so far end: a `[` before then is theirs.
  let tail = -1;
  // Each `](`, for the bound `destinations` reads a destination to (`HELD`).
  const openers: number[] = [];
  for (let k = t.indexOf("]("); k >= 0; k = t.indexOf("](", k + 1)) openers.push(k);
  let next = 0;
  const tag = new RegExp(TAG.source, "y");
  const blank = overTags ? undefined : lines?.map((l) => /^(?: {0,3}>)*[ \t]*\r?$/.test(l));
  let line = 0;
  for (let i = 0; i < t.length; i++) {
    const c = t[i];
    if (c === "\\") {
      if (t[i + 1] !== "\n") i++; // a `\` at a line's end escapes nothing: it's a hard break
    } else if (c === "<" && overTags && ((tag.lastIndex = i), tag.test(t))) i = tag.lastIndex - 1; // a whole tag holds none after it
    else if (c === "`" || c === "<") held = true;
    else if (c === "[") [open.push({ at: i, inside: i < tail }), (any = true)];
    else if (c === "]") {
      const o = open.pop();
      if (o) out.set(i, { open: o.at, sure: !held && !o.inside });
      else if (any) out.set(i, { open: -1, sure: false });
      // Every one's, the furthest kept: inside a tail read for a `](` that CommonMark reads as
      // none (a stray one's), an image's title may run past it (self-review, round 3).
      if (t[i + 1] === "(" && tail !== Infinity) {
        while (openers[next]! < i) next++;
        tail = Math.max(tail, linkTail(t, i, openers[next + HELD + 1] ?? t.length));
      }
    } else if (c === "\n") {
      line++;
      let k = i + 1;
      while (t[k] === " " || t[k] === "\t") k++;
      const ends = blank ? (blank[line] ?? true) : t[k] === "\n" || k >= t.length;
      if (ends) [open, held, any, tail] = [[], false, false, -1]; // a blank line: a paragraph's end
    }
  }
  return out;
}

/**
 * Where the destination and title after the `](` at `at` end, past the `)` after them, as
 * `destinations` reads them (to `limit`); with no `)` read, Infinity: the rest of the
 * paragraph may be theirs. (One cut at `limit` ends at the next `](`, and reads no `)`.)
 */
function linkTail(t: string, at: number, limit: number): number {
  const [s, e] = destinationAt(t, at + 2, limit, true);
  let k = e > s ? titleEnd(t, e, true) : e;
  while (t[k] === " " || t[k] === "\t") k++;
  if (t[k] === "\r") k++;
  if (t[k] === "\n") k++;
  while (t[k] === " " || t[k] === "\t") k++;
  return t[k] === ")" ? k + 1 : Infinity;
}

/**
 * The destination after `](` or `]:` (at `at`), read no further than `end`, as [start,
 * end, whether it ran into `end`]: past spaces and at most one line break, then `<…>`, or
 * up to whitespace (and in an inline link, a `)` that closes nothing).
 */
function destinationAt(t: string, at: number, end: number, inline: boolean): [number, number, boolean] {
  let k = at;
  while (k < end && (t[k] === " " || t[k] === "\t")) k++;
  // One line ending, as CommonMark reads one: `\n`, `\r\n` or `\r`. Read to the `\r` only,
  // `[ref]:` over a CRLF and its destination was no definition, and its references and
  // title stayed (code review).
  if (k < end && t[k] === "\r") k++;
  if (k < end && t[k] === "\n") k++;
  while (k < end && (t[k] === " " || t[k] === "\t")) k++;
  const s = k;
  if (t[k] === "<") {
    for (k++; k < end && t[k] !== ">" && t[k] !== "<" && t[k] !== "\n"; k++) if (t[k] === "\\" && t[k + 1] !== "\n") k++;
    return k < end && t[k] === ">" ? [s, k + 1, false] : [s, s, k >= end];
  }
  let depth = 0;
  for (; k < end; k++) {
    const c = t.charCodeAt(k);
    if (c <= 32) break;
    // A `\` escapes no space or line end: CommonMark's destination holds none, and read on
    // over each line end, a run of destinations each ran into the next ones' lines.
    if (c === 92 && t.charCodeAt(k + 1) > 32) k++;
    else if (inline && c === 40) depth++; // `(`
    else if (inline && c === 41 && depth-- === 0) break; // `)`
  }
  return [s, Math.min(k, end), k >= end];
}

/**
 * Where the title after a destination (which ends at `e`) ends, as CommonMark reads one:
 * past spaces and at most one line break, `"…"`, `'…'` or `(…)`, escapes aside, with no
 * blank line in it (that ends the paragraph) and no `(` in parentheses. `e` where there's
 * none. A definition's that starts on the next line has only spaces after it, to the line's
 * end: otherwise the definition ends before it, and it's text. Read regardless where that
 * fails closed: a definition's on its destination's line (with more after it, nothing is a
 * definition), and an inline link's (with no `)` after it, nothing is a link).
 * Linear over all of a text's titles: each ends at the next quote of its kind, or `(`, and
 * the next title of that kind starts there.
 */
function titleEnd(t: string, e: number, inline: boolean): number {
  const space = (c: string | undefined) => c === " " || c === "\t" || c === "\r";
  let k = e;
  while (space(t[k])) k++;
  const below = t[k] === "\n";
  if (below) for (k++; space(t[k]); ) k++;
  const open = t[k];
  if (open !== '"' && open !== "'" && open !== "(") return e;
  const close = open === "(" ? ")" : open;
  for (k++; k < t.length && t[k] !== close; k++) {
    if (t[k] === "\\" && t[k + 1] !== "\n") k++;
    else if (open === "(" && t[k] === "(") return e;
    else if (t[k] === "\n") {
      let j = k + 1;
      while (space(t[j])) j++;
      if (j >= t.length || t[j] === "\n") return e;
    }
  }
  if (k >= t.length) return e;
  let j = k + 1;
  while (space(t[j])) j++;
  return inline || !below || j >= t.length || t[j] === "\n" ? k + 1 : e;
}

/**
 * A tag of `tagReadings`'s: where it starts and ends, its name, whether it's still open at the
 * text's end, and each valued attribute: its name, where it starts, and its value's span.
 */
export type TagSpan = { at: number; end: number; name: string; open: boolean; attributes: TagAttribute[] };
export type TagAttribute = { name: string; at: number; start: number; end: number };

/** The tags of `text` in each of `tagsIn`'s readings, CommonMark's and a browser tokenizer's: each in order, apart. */
export function tagReadings(text: string): [TagSpan[], TagSpan[]] {
  const name = (s: string) => /^<([A-Za-z0-9-]+)/.exec(s)![1]!.toLowerCase();
  // Each attribute read in sequence from the tag's start, so a name inside another's quoted
  // value is none (code review: `class='src="'` was taken for a `src`).
  const valued = (m: RegExpMatchArray): TagAttribute[] =>
    [...m[0].matchAll(new RegExp(ATTRIBUTE.source, "dg"))].map((a) => {
      const g = [2, 3, 4].find((k) => a[k] !== undefined)!;
      return { name: a[1]!.toLowerCase(), at: m.index! + a.indices![1]![0], start: m.index! + a.indices![g]![0], end: m.index! + a.indices![g]![1] };
    });
  const commonmark: TagSpan[] = [...text.matchAll(TAG)].map((m) => ({ at: m.index, end: m.index + m[0].length, name: name(m[0]), open: false, attributes: valued(m) }));
  const browser: TagSpan[] = [];
  const open = /<[A-Za-z]/g;
  for (let m = open.exec(text); m; m = open.exec(text)) {
    const tag = browserTag(text, m.index);
    browser.push({ at: tag.at, end: tag.end, name: tag.name, open: tag.open === true, attributes: tag.values ?? [] });
    open.lastIndex = tag.end;
  }
  return [commonmark, browser];
}

/**
 * The tags of `text`, read once as `tagsIn` reads them (as CommonMark does, and as a
 * browser's tokenizer does: a quoted value across lines, `>` and all), and for an offset the
 * tag holding it in each reading. By binary search: each reading's tags are apart.
 */
export function tagsAround(text: string, readings = tagReadings(text)): (offset: number) => TagSpan[] {
  const [commonmark, browser] = readings;
  const holding = (tags: TagSpan[], k: number) => {
    let lo = 0;
    for (let hi = tags.length; lo < hi; ) {
      const mid = (lo + hi) >> 1;
      if (tags[mid]!.at <= k) lo = mid + 1;
      else hi = mid;
    }
    const tag = tags[lo - 1];
    return tag && k < tag.end ? tag : undefined;
  };
  // Each reading's, apart: they may disagree about which tag it is (code review, round 13: a
  // code span's `<b title="` read as a tag by the browser's reading, the `<a` after it by
  // CommonMark's), and each is read as itself.
  return (k) => [holding(commonmark, k), holding(browser, k)].filter((t): t is TagSpan => t !== undefined);
}

/** `open`: still open at the end of the text, a tag only where something renders after it (`destinations`). */
type Tag = { at: number; end: number; name: string; attributes: [string, string][]; open?: true; values?: TagAttribute[] };

/**
 * The tags in `t`, with their attributes: as CommonMark reads a tag (raw HTML in a
 * paragraph), and as a browser's tokenizer reads them in order (in a raw HTML block a
 * browser takes tags CommonMark wouldn't: `<a href="x" "y">`). The browser's reading
 * stops at a tag still open at the end, as a browser does; CommonMark's reads on.
 */
function tagsIn(t: string): Tag[] {
  const out: Tag[] = [];
  for (const m of t.matchAll(TAG)) out.push({ at: m.index, end: m.index + m[0].length, name: /^<([A-Za-z0-9-]+)/.exec(m[0])![1]!.toLowerCase(), attributes: attributesOf(m[0]) });
  // A browser's tokenizer, simplified: a tag is `<`, a letter and a name, then
  // attributes, each a name (to whitespace, `/`, `>` or `=`) and maybe `=` and a value,
  // quoted (across lines, `>` included) or up to whitespace or `>`.
  const open = /<[A-Za-z]/g;
  for (let m = open.exec(t); m; m = open.exec(t)) {
    const tag = browserTag(t, m.index);
    out.push(tag);
    open.lastIndex = tag.end;
  }
  return out;
}

/** The tag at `at` (a `<` and a letter) as `tagsIn`'s browser tokenizer reads it. */
function browserTag(t: string, at: number): Tag {
  const space = (c: string | undefined) => c === " " || c === "\t" || c === "\n" || c === "\r" || c === "\f";
  let k = at + 1;
  while (k < t.length && !space(t[k]) && t[k] !== "/" && t[k] !== ">") k++;
  const tag: Tag = { at, end: -1, name: t.slice(at + 1, k).toLowerCase(), attributes: [] };
  while (k < t.length) {
    while (k < t.length && (space(t[k]) || t[k] === "/")) k++;
    if (t[k] === ">") {
      tag.end = k + 1;
      break;
    }
    const n = k++;
    while (k < t.length && !space(t[k]) && t[k] !== "/" && t[k] !== ">" && t[k] !== "=") k++;
    const name = t.slice(n, k).toLowerCase();
    let j = k;
    while (space(t[j])) j++;
    if (t[j] !== "=") {
      tag.attributes.push([name, ""]);
      continue;
    }
    for (j++; space(t[j]); j++);
    if (t[j] === '"' || t[j] === "'") {
      const close = t.indexOf(t[j]!, j + 1);
      if (close < 0) break;
      tag.attributes.push([name, t.slice(j + 1, close)]);
      (tag.values ??= []).push({ name, at: n, start: j + 1, end: close });
      k = close + 1;
    } else {
      for (k = j; k < t.length && !space(t[k]) && t[k] !== ">"; k++);
      tag.attributes.push([name, t.slice(j, k)]);
      (tag.values ??= []).push({ name, at: n, start: j, end: k });
    }
  }
  // Still open at the end of the markdown, it may not be once rendered (`destinations`).
  if (tag.end < 0) [tag.end, tag.open] = [t.length, true];
  return tag;
}

// A tag as CommonMark reads one (see UNSHOWN), and each of its attributes with its value.
const TAG = /<[A-Za-z][A-Za-z0-9-]*(?:\s+[A-Za-z_:][A-Za-z0-9_.:-]*(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'=<>`]+))?)*\s*\/?>/g;
const ATTRIBUTE = /\s([A-Za-z_:][A-Za-z0-9_.:-]*)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/g;
/** A tag's valued attributes, each name lower-cased with its value (as `tagsIn` reads CommonMark's). */
const attributesOf = (s: string): [string, string][] => [...s.matchAll(ATTRIBUTE)].map((a) => [a[1]!.toLowerCase(), a[2] ?? a[3] ?? a[4]!]);
const REFRESH = /^\s*[\d.]*\s*[;,]\s*(?:url\s*=\s*)?["']?([^"'\s]*)/i;
/** An attribute's value with its character references decoded. */
function decoded(value: string): string {
  return decodeText(value, false);
}
/**
 * The URLs an attribute's value holds: a list for some (`srcset` and `imagesrcset` by
 * commas, each URL then a descriptor; `ping` and `archive` by whitespace), one otherwise.
 */
function urlsIn(name: string, value: string): string[] {
  if (name === "srcset" || name === "imagesrcset") return value.split(",").map((u) => u.trim().split(/\s+/)[0]!);
  if (name === "ping" || name === "archive") return value.split(/\s+/).filter(Boolean);
  return [value];
}

// The attributes HTML reads as a URL.
export const URL_ATTRIBUTES: ReadonlySet<string> = new Set(["href", "src", "srcset", "imagesrcset", "action", "formaction", "data", "poster", "cite", "background", "longdesc", "usemap", "ping", "archive", "codebase", "manifest", "icon", "xlink:href"]);
// A URL attribute as written, wherever it stands: its name, then `=` (`breakoutDestinations`). And
// `content`, a refresh's (`0; url=…`), whatever tag holds it: a `<meta>` two values deep renders;
// and `srcdoc`, a document `srcdocLines` reads.
const URL_ATTRIBUTE = new RegExp(`(?<![\\w:.-])(${[...URL_ATTRIBUTES, "content", "srcdoc"].join("|")})[\\t\\n\\f\\r ]*=[\\t\\n\\f\\r ]*`, "gi");

/**
 * Whether a URL into the knowledge repo on GitHub (any branch; blob, tree, raw…) names a
 * path under the knowledge root that is no page here: a page on another branch, say,
 * which never loads, so its ACL can't be read. It fails closed as a relative link does.
 * A loaded visible page the URL may also be read as settles it (a branch can be named
 * `knowledge/…` too). A URL elsewhere can't be told from one to another site's page.
 */
function namesNoPage(url: string, names: PageNames, markdown = false): boolean {
  // A `\` is a `/` to a browser reading it as written (raw HTML, text), but a markdown
  // destination's reaches the href as `%5C` (renderers percent-encode it), which a
  // browser keeps: there each is a reading of its own.
  return (markdown && url.includes("\\") ? [url, url.replace(/\\/g, "%5C")] : [url]).some((u) => namesNoPageAs(u, names));
}

function namesNoPageAs(url: string, names: PageNames): boolean {
  const web = webUrl(url);
  if (!web) return false;
  // Decoded by now, so a mark percent-encoded in it (`%5Bslug%5D.md`) goes as from the names.
  const u = fold(`${web.host}${names.strip ? names.strip(web.path) : web.path}`);
  const prefix = names.repoUrls.find((p) => u.startsWith(p));
  if (!prefix) return false;
  let noPage = false;
  let readings = 0;
  for (let at = u.indexOf(`/${names.root}/`, prefix.length - 1); at >= 0; at = u.indexOf(`/${names.root}/`, at + 1)) {
    // Past a few readings it fails closed: no real branch name holds that many.
    if (++readings > READINGS) return u.endsWith(".md");
    const path = posix.normalize(u.slice(at + 1));
    if (inHiddenAssets(path, names)) return true;
    if (names.paths.get(path) === false) return false;
    if (path.endsWith(".md")) noPage = true;
  }
  return noPage;
}
const READINGS = 8;

/**
 * A web URL's host and path as a browser reads them, by the platform's URL parser (merge
 * gate, PR 13: a port, then a fullwidth `ｇ`, got past a prefix): the host mapped as a
 * browser maps it (to ASCII, lower case, percent-decoded), without userinfo, port, a
 * trailing dot or `www.`; the path decoded, in lower case. Undefined if it isn't one.
 * Without a scheme it's read as one written in text (`github.com/acme/…`).
 */
function webUrl(url: string): { host: string; path: string } | undefined {
  const at = webParse(url);
  return at && { host: at.hostname.replace(/\.$/, "").replace(/^www\./, ""), path: decodedPath(at).toLowerCase() };
}

/** A web URL parsed as a browser parses it (`webUrl`), or undefined. */
function webParse(url: string): URL | undefined {
  // A URL parser drops tabs and line breaks first, wherever they are (`h` + break + `ttps:`).
  const u = url.replace(/[\t\n\r]/g, "").trim();
  try {
    const at = new URL(/^[a-z][a-z0-9+.-]*:/i.test(u) ? u : `https://${u.replace(/^[\\/]*/, "")}`);
    return at.protocol === "https:" || at.protocol === "http:" ? at : undefined;
  } catch {
    return undefined;
  }
}

/** A parsed URL's path, percent-decoded: each run of escapes on its own, so a malformed one leaves the rest read (`100%/x%2Fy.md`). */
const decodedPath = (at: URL): string => percentDecoded(at.pathname);

/**
 * A URL as written, read as the one it stands for, so two ways of writing one compare equal:
 * CommonMark's escapes and character references decoded, then percent-encoding (code review:
 * `&#32;` for a recorded `%20`).
 */
export function decodedUrl(s: string): string {
  // Every named reference, as CommonMark decodes a destination's (Codex: `&eacute;`).
  const unescaped = s.replace(/\\([!-/:-@[-`{-~])|&(?:#x[0-9a-f]{1,6}|#[0-9]{1,7}|[a-z][a-z0-9]{1,31});/gi, (m, esc?: string) => esc ?? decodeHTMLStrict(m));
  return unescaped.replace(/(?:%[0-9a-fA-F]{2})+/g, (m) => {
    try {
      return decodeURIComponent(m);
    } catch {
      return m;
    }
  });
}

/**
 * `s` with character references, and with `escapes` CommonMark's backslash escapes, decoded;
 * non-ASCII kept, for a URL parser to read. With `strict`, as CommonMark decodes them: a
 * numeric reference needs its `;` (HTML reads `&#46` in an attribute as `.`).
 */
export function decodeText(s: string, escapes: boolean, strict = false): string {
  return s.replace(/\\([!-/:-@[-`{-~])|&(?:#(\d+)(;?)|#[xX]([0-9a-fA-F]+)(;?)|([A-Za-z][A-Za-z0-9]{0,31});)/g, (m, esc?: string, dec?: string, decEnd?: string, hex?: string, hexEnd?: string, name?: string) => {
    if (esc !== undefined) return escapes ? esc : m;
    if (strict && (decEnd === "" || hexEnd === "")) return m;
    const code = dec !== undefined ? Number(dec) : hex !== undefined ? Number.parseInt(hex, 16) : undefined;
    if (code !== undefined) return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : "\ufffd";
    // One for a non-ASCII character this doesn't know stands for it as `fold` does: SUB.
    return ASCII_REFERENCES[name!] ?? SUB;
  });
}

/**
 * The lines of `text` (read as prose, decoded) holding a GitHub URL into the knowledge
 * repo that names no page (`namesNoPage`), however it's written: a bare URL, an autolink,
 * in code. Destinations are `destinationLines`', but a URL needs no link around it.
 */
function repoUrlLines(text: string, names: PageNames, loose: () => boolean[], links?: ReadonlySet<string>): Set<number> {
  const marked = new Set<number>();
  if (!names.repoUrls.length && !names.site) return marked;
  const lines = text.split("\n");
  const block = text.includes("\\") ? htmlBlockPrefixes(lines) : [];
  // Each line decoded (with CommonMark's escapes, but on a raw HTML block's lines without
  // them, as HTML reads them there), and again as it renders (markup inside a URL is gone
  // on screen), each with its paths' folding. Then every token that may be a URL is read
  // by the URL parser, which maps a host as a browser does (`ｇithub.com`, `github。com`).
  // What a line reads as is asked once of each names, as most read alike in every reading.
  // Not normalized here: the parser maps a host itself, and NFKC would change a path
  // (`𝔄.md` is `A.md` to it).
  // And percent-decoded, as a hidden page's path is read in text (`…%2Fdocs/moved%2Fsecret`):
  // there a hidden page's route hides it, naming nothing doesn't (no link reads it so).
  const hiding = (folded: PageNames) =>
    eachOnce((line) => repoUrlNamesNoPage(line, folded) || (!!folded.site && (siteUrlsHide(line, folded, links) || (line.includes("%") && siteUrlsHide(percentDecoded(line), folded, NO_LINKS)))));
  const written = hiding(names);
  const readings: [(l: string, i: number) => string, (line: string) => boolean][] = [[(l, i) => decodeText(l, block[i] === undefined), written]];
  // And with CommonMark's escapes on a raw HTML block's lines too, as the name sweep reads
  // both: a reader sees `broken\-route` there as the route `broken-route` (found by the fuzz).
  if (block.some((p) => p !== undefined)) readings.push([(l) => decodeText(l, true), written]);
  if (names.rendered) {
    const rendered = hiding(names.rendered);
    for (const show of renderings(text)) readings.push([(l) => decodeText(show(l), true), rendered]);
  }
  for (const [read, hides] of readings) {
    lines.forEach((l, i) => {
      if (!marked.has(i) && hides(read(l, i))) marked.add(i);
    });
  }
  // And with no mark at all, as `namingLines` reads a path. There a docs site's route hides only a
  // hidden page's: one a mark cut short names nothing.
  for (const { bare, only } of bareReadings(names, lines, loose)) {
    const hides = eachOnce((line) => repoUrlNamesNoPage(bare.strip(line), bare) || (!!bare.site && siteUrlsHide(bare.read(line), bare, NO_LINKS)));
    for (const shown of bareRenderings(text, bare.marks)) {
      lines.forEach((l, i) => {
        if (!marked.has(i) && only[i] && hides(decodeText(shown(l), true))) marked.add(i);
      });
    }
  }
  return marked;
}
/** Whether a line holds a URL into the repo that names no page (`namesNoPage`). */
function repoUrlNamesNoPage(line: string, names: PageNames): boolean {
  return names.repoUrls.length > 0 && line.split(/[\s"'<>`|[\]()]+/).some((token) => urlish(token) && namesNoPage(token.replace(/[).,;:!*_~]+$/, ""), names));
}
/**
 * Whether a line names a hidden page by a URL on the docs site, however it's written: an
 * autolink, a bare URL, in code. Each URL is read whole to the next space, quote or `<` (a
 * slug may hold `(old)` or end in `_`: review, round 4), and cut at a parenthesis, bracket
 * or `|`; each such reading also as GFM ends a bare URL (a sentence's `.` cut, a `)` only
 * while unpaired), the two read together. A route naming nothing fails closed only where it's a link CommonMark
 * reads (`links`, an autolink): a bare URL's or a piece's could be cut short by markup.
 */
function siteUrlsHide(line: string, names: PageNames, links?: ReadonlySet<string>): boolean {
  // As GFM ends a bare URL: trailing punctuation, and a `)` only while unpaired, so
  // `…/setup(old))` is `…/setup(old)`.
  // One pass from the end (code review, round 5: cutting one `)` at a time was quadratic).
  const paired = (t: string) => {
    let closes = 0;
    for (const c of t) closes += c === ")" ? 1 : c === "(" ? -1 : 0;
    let end = t.length;
    for (; end > 0; end--) {
      const c = t[end - 1]!;
      if (c === ")" && closes > 0) closes--;
      else if (!".,;:!?*_~".includes(c)) break;
    }
    return t.slice(0, end);
  };
  for (const wide of line.split(/[\s"'<>`]+/)) {
    for (const piece of new Set([wide, ...wide.split(/[|[\]()]+/)])) {
      // And from every place the site's host starts one: after a scheme a browser can't
      // parse (`https:%2F/docs.example.com/…`), or inside an archive's URL, even after the
      // host stood once already (code review, round 4), it's still the site's URL. Past a
      // few such places it fails closed, as a repo URL's readings do: linear.
      // The places a host starts: as written, or wherever one can (the token's start, after a
      // separator a URL holds before a host) and a URL parser reads the site's there, mapped
      // as it maps one: percent-encoded, fullwidth, IDNA's dots, what IDNA ignores (code
      // review, rounds 7 and 8: `https://ｄｏｃｓ.example.com/…`, `web/docs%2eexample.com/…`
      // inside an archive's URL). Past eight places (round 6: places, not the readings each
      // gives) it fails closed.
      const places = new Set([...piece.matchAll(names.site!.at)].map((m) => m.index));
      // Parsed only where the pattern can't see a host: one percent-encoded or not in ASCII
      // (an ASCII one it finds at the same places, in any case). Where each position's
      // authority ends, found in one pass from the end: linear.
      if (/[%\u0080-\uffff]/.test(piece)) {
        const stop = new Int32Array(piece.length + 1).fill(piece.length);
        for (let k = piece.length - 1; k >= 0; k--) stop[k] = "/\\?#".includes(piece[k]!) ? k : stop[k + 1]!;
        for (const m of piece.matchAll(/(?:^|[\/\\=?&:@(])(?=[^\/\\=?&:@(])/g)) {
          const at = m.index + m[0].length;
          if (stop[at]! - at <= HOST_LENGTH && /[%\u0080-\uffff]/.test(piece.slice(at, stop[at])) && hostAt(piece, at, stop[at]) === names.site!.name) places.add(at);
        }
      }
      if (places.size > HOST_READINGS) return true;
      // From each: the host, and the scheme before its `//`, which says what port is its
      // default (`HTTP://…:80`). Past any userinfo to that `//` (merge gate, PR 53, round 3:
      // `http://user@docs.example.com:80/…`): a host after an `@` starts at its authority's
      // start, where the last `/`, `\`, `?` or `#` before it ends. At most eight places: linear.
      const starts: number[] = [];
      for (const at of places) {
        starts.push(at);
        let from = at;
        if (piece[at - 1] === "@") while (from > 0 && !"/\\?#".includes(piece[from - 1]!)) from--;
        if (from < 2 || !/[\\/]{2}/.test(piece.slice(from - 2, from))) continue;
        const scheme = /[a-z][a-z0-9+.-]*:$/i.exec(piece.slice(Math.max(0, from - 34), from - 2));
        if (scheme && from - 2 > scheme[0].length) starts.push(from - 2 - scheme[0].length);
      }
      for (const u of [piece, ...starts.map((at) => piece.slice(at))]) {
        if (urlish(u) && siteUrlHides([u, paired(u)], names, !links || isLink(links, commonmarkPath(u).folded))) return true;
      }
    }
  }
  return false;
}

const HOST_READINGS = 8;
const HOST_LENGTH = 320;

const NO_LINKS: ReadonlySet<string> = new Set();

/** The host name starting at `at` in `s`, as a URL parser decodes it (to the next `/`, `\`, `?` or `#`; userinfo and port cut). Linear: it stops at the next separator. */
function hostAt(s: string, at: number, stopAt?: number): string {
  let end = stopAt ?? at;
  // No host is longer than DNS allows (253, a port and userinfo aside): linear, however
  // many places are tried.
  if (stopAt === undefined) while (end < s.length && !"/\\?#".includes(s[end]!)) if (++end - at > HOST_LENGTH) return "";
  const authority = s.slice(at, end);
  const at2 = webParse(`https://${authority.slice(authority.lastIndexOf("@") + 1)}/`);
  return at2 ? at2.hostname.replace(/\.$/, "") : "";
}

/**
 * Whether a token may be a URL with a path, for the URL parser to read: it has a scheme,
 * or its first part (past any slashes, as in `//github.com/…`) looks like a host and a
 * slash follows. Linear: a regex that tried every split backtracked on long tokens.
 */
function urlish(token: string): boolean {
  if (/^[a-z][a-z0-9+.-]*:/i.test(token)) return true;
  const start = token.search(/[^/\\]/);
  if (start < 0) return false;
  const slash = token.slice(start).search(/[/\\]/);
  return slash > 0 && /[.%\u3002\uff0e\uff61]/.test(token.slice(start, start + slash));
}

const AUTHORITY = /^(?:[a-z][a-z0-9+.-]*:)?\/\/[^/]*/i;
const SCHEME = /^[a-z][a-z0-9+.-]*:/i;
const isUrl = (t: string) => AUTHORITY.test(t.trim()) || SCHEME.test(t.trim());

/** Answers already worked out for one text: a dense text repeats the same tokens. */
type Memo = { to: Map<string, boolean | undefined>; tail: Map<string, { hidden: boolean; length: number } | undefined>; junk: Map<string, boolean> };
const memoized = <T>(m: Map<string, T>, key: string, f: () => T): T => {
  if (m.has(key)) return m.get(key) as T;
  const v = f();
  m.set(key, v);
  return v;
};

/**
 * The page a reference, as written from page `from`, resolves to as a link would: true if
 * hidden, false if visible, undefined for a URL or a path that is no page. Not cut at `?`
 * or `#`: the token ends with a hidden page's file name, so one before it is part of that
 * name (`%23`) or puts the path in a query (`?next=../x.md`).
 */
function resolvesTo(token: string, from: string, names: PageNames): boolean | undefined {
  const t = token.trim();
  if (isUrl(t)) return undefined;
  return names.paths.get(t.startsWith("/") ? posix.normalize(t.slice(1)) : posix.normalize(posix.join(posix.dirname(from), t)));
}

/**
 * The page a URL or an unresolved path names by what it ends with: the longest tail (two
 * segments or more) that is a page's repo path or its path under the root. Its length
 * says how specific the match is.
 */
function endsWith(token: string, names: PageNames): { hidden: boolean; length: number } | undefined {
  const t = token.trim();
  const authority = AUTHORITY.exec(t);
  const scheme = SCHEME.exec(t);
  const path = authority ? t.slice(authority[0].length) : scheme ? t.slice(scheme[0].length) : t;
  const segs = posix.normalize(path).split("/").filter((s) => s && s !== "." && s !== "..");
  for (let n = Math.min(segs.length, names.depth); n >= 2; n--) {
    const tail = segs.slice(-n).join("/");
    const hidden = names.paths.get(tail) ?? names.under.get(tail);
    if (hidden !== undefined) return { hidden, length: tail.length };
  }
  return undefined;
}

/**
 * Whether the references that may end at one place name a hidden page. One that resolves
 * to a hidden page as a link decides. One that resolves to a visible page says what a
 * relative path there means: `<../team space/x/y.md>` and, from inside `team space/`,
 * `x/y.md` are that page, not a hidden `x/y.md`, and a start one character earlier only
 * glues junk to it. A URL's tail still counts: a later start inside it (after a port's
 * `:`, say) can resolve to a visible page while the URL names a hidden one. (`url` says
 * which tokens are URLs; the sweep's leaves out spans no URL could be.) Of what's left,
 * the most specific tail decides.
 */
function namesHidden(tokens: string[], from: string, names: PageNames, memo?: Memo, url: (t: string) => boolean = isUrl, junk: string[] = []): boolean {
  const resolve = (t: string) => (memo ? memoized(memo.to, t, () => resolvesTo(t, from, names)) : resolvesTo(t, from, names));
  const tail = (t: string) => (memo ? memoized(memo.tail, t, () => endsWith(t, names)) : endsWith(t, names));
  let visible = false;
  for (const t of tokens) {
    const to = resolve(t);
    if (to === true) return true;
    if (to === false) visible = true;
  }
  // Starts that may only be junk in front (`cancelsJunk`), read when no other start
  // resolves to a page: `(draft)/../../x.md` is a directory's own name, `"../../x.md` isn't.
  if (!visible) for (const t of junk) if (resolve(t) === true) return true;
  let best: { hidden: boolean; length: number } | undefined;
  for (const t of tokens) {
    if (visible && !url(t)) continue;
    const e = tail(t);
    if (e && (!best || e.length > best.length || (e.length === best.length && e.hidden))) best = e;
  }
  return best?.hidden ?? false;
}


/**
 * Marks the lines of `v` that name a hidden page: from where a reference to it could start,
 * but no further back than the first line of the block that holds the name (`block`, by
 * line). No reference CommonMark resolves spans two blocks, and from the earliest start the
 * sweep took every line above, words back and over lines joined, from the top of the text
 * (`# TIntro.See …`, joined). A browser reads a tag on across blocks from raw HTML (an HTML
 * block ends at a blank line, its quote still open: fallback self-review), so no further
 * back than the first block holding raw HTML either (`block.html`): above it, CommonMark's
 * output leaves no tag open. And not below where the pass in place changed the text
 * (`block.changed`): that pass replaces some links from a `[` inside their label (in a code
 * span, say), leaving the label's start a block above, and a definition it blanks can make
 * the rest of its paragraph a raw HTML block that hides a reference (an `<img>` alone on the
 * next line). The sweep took those from a hidden name below, and there it still does.
 * A table's row is a block of its own (`block.rows`), wherever that pass changed the text: it's read as one in what
 * that left, and a path runs through no `|` that starts one.
 * With `only`, a name none of whose lines it holds is passed over.
 */
function scan(v: ScanView, from: string, names: PageNames, marked: Set<number>, block: Blocks, only?: boolean[]): void {
  const D = v.text;
  const memo: Memo = { to: new Map(), tail: new Map(), junk: new Map() };
  // Each hidden page with a file name, as a path from this page's directory.
  const relative = new Map<string, string[]>();
  const relativeTo = (name: string) =>
    memoized(relative, name, () => (names.spelled.get(name) ?? []).map((path) => posix.relative(posix.dirname(from), path)).filter((r) => r.includes("/")));
  // Where each `<`, `"` and `'` stands as written, found once on first use: a reference that
  // may hold spaces starts after the nearest one of its delimiter.
  const quotes = once(() =>
    ["<", '"', "'"].map((c) => {
      const at: number[] = [];
      for (let i = D.indexOf(c); i >= 0; i = D.indexOf(c, i + 1)) if (v.raw(i)) at.push(i);
      return at;
    }),
  );
  // From offset `i` to `j`, no line above the first of the block holding `name` (an offset)
  // or of the first block holding raw HTML, unless the pass in place changed a line above that.
  const mark = (i: number, j: number, name: number) => {
    let first = v.lineOf(i);
    const at = v.lineOf(name);
    const row = first < at && block.rows().has(at);
    const top = Math.min(row ? at : (block.start[at] ?? 0), block.html);
    if (first < top && (row || block.changed >= top)) first = top;
    if (only && !only.slice(first, v.lineOf(j) + 1).includes(true)) return;
    for (let l = first; l <= v.lineOf(j); l++) marked.add(l);
  };
  for (let e = D.indexOf(".md"); e >= 0; e = D.indexOf(".md", e + 1)) {
    const end = e + 3;
    // The hidden file names ending here that start a segment; s, the rightmost start.
    let s = -1;
    const ending: string[] = [];
    // Where one is spelled out right after a character of a path that may be none: a `~`, a folder's own
    // (`ops~old/x.md`) or a mark, which may show or not (`old~~x/y.md~~`); or one decoded, which code and a bare
    // URL show as written (`old&#45;x/y.md`). Each is read apart from the rest, so a visible page it names from
    // here says nothing of the path it may be the end of.
    const after: number[] = [];
    const maybe = (k: number) => D[k] === "~" || (D[k] !== "/" && !v.raw(k));
    for (const [len, set] of names.names) {
      const at = end - len;
      if (at < 0 || !set.has(D.slice(at, end))) continue;
      if (at === 0 || D[at - 1] === "/" || startsAfter(D, at - 1)) {
        ending.push(D.slice(at, end));
        s = Math.max(s, at);
      } else if (maybe(at - 1)) after.push(at);
    }
    const apart = () => {
      const j = after.find((j) => namesHidden([D.slice(j, end)], from, names, memo, () => false));
      if (j !== undefined) mark(j, end - 1, Math.max(s, j));
    };
    if (s < 0) {
      apart();
      continue;
    }
    // Where the reference could start: after any character a path can't hold, back to
    // whitespace as written; then after the nearest `<`, `"` and `'`.
    const starts: number[] = [];
    const floor = Math.max(0, s - REACH);
    let unsure = false;
    let k = s - 1;
    for (; k >= floor; k--) {
      const c = D[k]!;
      if (writtenSpace(v, k)) break; // a line break too: a space in the prose view
      if (startsAfter(D, k)) starts.push(k + 1);
    }
    if (k < floor && floor > 0) unsure = true; // ran past REACH
    starts.push(k + 1);
    if (!unsure && k >= 0) {
      // A path with spaces in prose or code (`knowledge/team space/x.md`): the starts of the
      // one or two words before, so the whole path is read too and can name a visible page.
      for (let q = k, words = 0; words < WORDS_BACK && q >= floor; words++) {
        while (q >= floor && writtenSpace(v, q)) q--;
        if (q < floor) break;
        for (; q >= floor && !writtenSpace(v, q); q--) if (startsAfter(D, q)) starts.push(q + 1);
        if (q < floor && floor > 0) break;
        starts.push(q + 1);
      }
      for (const at of quotes()) {
        const before = at[firstAtOrAfter(at, k) - 1]; // the nearest before `k`, if any
        if (before !== undefined && before >= floor) starts.push(before + 1);
      }
    }
    if (unsure) {
      mark(Math.max(floor, k + 1), end - 1, s);
      continue;
    }
    // A hidden page's path under the root, or from this page's directory, spelled out
    // (spaces and all) where a path can start: read from there too (with any `./` and
    // `../` before it), so it resolves from this page like any other start. Not as the
    // tail of a longer path (`team space/x/y.md`).
    // A hidden page's repo path spelled out, spaces and all, anywhere (a URL holds it too,
    // after its `/`): a start, so a visible page whose path ends with it still decides.
    for (const path of ending.flatMap((n) => names.spelled.get(n) ?? [])) if (end - path.length >= 0 && D.slice(end - path.length, end) === path) starts.push(end - path.length);
    for (const rel of ending.flatMap((n) => [...(names.spelledUnder.get(n) ?? []), ...relativeTo(n)])) {
      let j = end - rel.length;
      if (j < 0 || D.slice(j, end) !== rel) continue;
      // Never from a negative position: `startsWith` reads one from 0, so a text that began
      // with `../` stepped back forever.
      for (;;) {
        if (j >= 3 && D.startsWith("../", j - 3)) j -= 3;
        else if (j >= 2 && D.startsWith("./", j - 2)) j -= 2;
        else break;
      }
      if (j === 0 || startsAfter(D, j - 1)) starts.push(j);
      else if (maybe(j - 1)) after.push(j);
    }
    const isJunk = (j: number) => memoized(memo.junk, D.slice(j, end), () => cancelsJunk(D.slice(j, end)));
    const read = starts.filter((j) => !isJunk(j));
    const junk = starts.filter(isJunk);
    // A URL as written holds no space, quote, angle or square bracket, or backtick: a
    // "URL" spanning those is two things read as one (`…/a.md "title"[b](c/x.md`).
    const urls = new Set(read.filter((j) => isUrl(D.slice(j, end)) && !writtenDelimiter(v, j, end)).map((j) => D.slice(j, end)));
    if (namesHidden(read.map((j) => D.slice(j, end)), from, names, memo, (t) => urls.has(t), junk.map((j) => D.slice(j, end)))) mark(Math.min(...starts), end - 1, s);
    else apart();
  }
}

type Blocks = { start: number[]; changed: number; html: number; rows: () => ReadonlyMap<number, number> };
/**
 * For each line of `text`, the first line of the CommonMark leaf block that holds it (a
 * paragraph, heading, code or HTML block, thematic break): one a blank line doesn't end (a
 * fence, `<pre>`) holds its blank lines too. A line no leaf block holds (one of a paragraph of
 * definitions only, which leaves none) takes the first of its run of lines up to a blank one.
 * And `html`, the first line of the leaf block holding the first raw HTML, a block or inline
 * (a browser ends a processing instruction, CDATA or a comment sooner than CommonMark, and
 * reads on what's after as a tag): `Infinity` with none. A bare `<br>` leaves nothing to read on, so it's none.
 * And `rows`, the lines that are a table's row to every reader (`tableRows`), read where one is asked for.
 */
function blockStarts(text: string, lines: string[], changed: number): Blocks {
  const out = lines.map(() => -1);
  let html = Infinity;
  const walker = new Parser().parse(text).walker();
  for (let e = walker.next(); e; e = walker.next()) {
    const n = e.node;
    if (!e.entering) continue;
    if (html === Infinity && (n.type === "html_block" || n.type === "html_inline") && !isBreakTag(n)) {
      let b: Node | null = n;
      while (b && !(b.sourcepos && LEAF_BLOCKS.has(b.type))) b = b.parent;
      html = b?.sourcepos ? b.sourcepos[0][0] - 1 : 0;
    }
    if (!n.sourcepos || !LEAF_BLOCKS.has(n.type)) continue;
    const [[a], [b]] = n.sourcepos;
    for (let l = a - 1; l < Math.min(b, lines.length); l++) out[l] = a - 1;
  }
  let run = 0;
  lines.forEach((l, i) => {
    if (!l.slice(CONTAINER.exec(l)![0].length).trim()) run = i + 1;
    else if (out[i] === -1) out[i] = run;
  });
  return { start: out, changed, html, rows: once(() => tableRows(text)) };
}
const LEAF_BLOCKS = new Set(["paragraph", "heading", "code_block", "html_block", "thematic_break"]);

/** How a line shows: as CommonMark ends what renders as nothing and, where it differs, as a browser does; and where a `<br>` breaks one, as it's `drawn` too. */
type Show = (line: string) => string;
const shows = (text: string, show: (line: string, shortest: boolean, breaks: boolean) => string): Show[] =>
  (SHORTER.test(text) ? [false, true] : [false]).flatMap((shortest): Show[] => [(l) => show(l, shortest, false), ...(BREAK_TAG.test(text) ? [(l: string) => drawn(show(l, shortest, true))] : [])]);
const renderings = (text: string): Show[] => shows(text, unshown);
/**
 * The same for a reading with `marks` gone (`strip`), both once paired ones are (a code span's edge
 * spaces go with it) and from the marks as written (`unmark` may take an escaped one for a closer,
 * and leave its `\`). A `\` before a mark escapes it, and goes with it; it may be a path's `/` too
 * (`knowledge\~ops`), so where there is one, each is also read with it kept.
 */
function bareRenderings(text: string, marks: string): Show[] {
  const bare = [...shows(text, unshown), ...shows(text, untagged)];
  const after = String.raw`(?<=\\)${anyOf(marks)}+`;
  if (!new RegExp(after).test(text)) return bare;
  const each = new RegExp(after, "g");
  return [...bare, ...bare.map((show): Show => (l) => show(l).replace(each, ""))];
}

// Where a run of `_` may open emphasis, and where it may close it (CommonMark): with a letter or digit
// on both sides it does neither.
const OPENS = /(?<![\p{L}\p{N}_])_+(?=[^\s_])/gu;
const CLOSES = /(?<=[^\s_])_+(?![\p{L}\p{N}_])/gu;
/**
 * The lines where a `_` may be a mark, and not show: those holding one, in a block where one may open
 * emphasis and a later one close it. Anywhere else each shows, and is the text's own.
 */
function looseLines(lines: string[], blocks: () => Blocks): boolean[] {
  const loose = lines.map(() => false);
  if (!lines.some((l) => l.includes("_"))) return loose;
  const block = blocks();
  for (let from = 0, to; from < lines.length; from = to) {
    to = from + 1;
    while (to < lines.length && block.start[to] === block.start[from]) to++;
    // Escaped, one is no mark, and stands beside the next as punctuation does.
    const text = lines.slice(from, to).join("\n").replace(/\\[^]/g, "..");
    if (!text.includes("_")) continue;
    const open = text.search(OPENS);
    let close = -1;
    for (const m of text.matchAll(CLOSES)) close = m.index;
    if (open >= 0 && close > open) for (let l = from; l < to; l++) loose[l] = lines[l]!.includes("_");
  }
  return loose;
}

/**
 * The names with marks gone, and the lines each is read on: those with a mark but `_`, or where one
 * may be encoded, and those where a `_` may be one (`looseLines`). Any other line is as it was read
 * before (a visible `ab.md` there is no hidden `a~b.md`).
 */
function bareReadings(names: PageNames, lines: string[], loose: () => boolean[]): { bare: BareNames; only: boolean[] }[] {
  if (!names.underscored || !names.unmarked) return [];
  const marky = lines.map((l) => MARKED.test(l));
  return [...(marky.includes(true) ? [{ bare: names.underscored, only: marky }] : []), ...(loose().includes(true) ? [{ bare: names.unmarked, only: loose() }] : [])];
}
const MARKED = new RegExp(`${anyOf(MARKS_BUT_UNDERSCORE)}|${ENCODED.source}`);

/** `f`, worked out once for each text it's asked of. */
const eachOnce = <T>(f: (s: string) => T): ((s: string) => T) => {
  const said = new Map<string, T>();
  return (s) => memoized(said, s, () => f(s));
};

const once = <T>(f: () => T): (() => T) => {
  let got: { value: T } | undefined;
  return () => (got ??= { value: f() }).value;
};

/**
 * The lines of `text`, on page `from`, that name a hidden page: see the module comment.
 */
export function namingLines(text: string, from: string, names: PageNames, depth = 0, inherited: string[] = [], liberal = false, gone?: Set<string>, changed = Infinity): Set<number> {
  // CommonMark ends a line at `\r\n` and at a lone `\r` too, and so does a browser reading
  // HTML; the sweep reads lines ending at `\n`, and a `\r` before one ended a destination
  // there (`[ref]:`, then `\r\n` and the destination on the next line, went unread). So with
  // a `\r`, the text is read with each line ending as `\n`, line for line as they read it,
  // and each line of `text` holding a line marked there is marked.
  if (text.includes("\r")) {
    const ours = [0]; // for each line read, the line of `text` that holds it
    for (let i = 0, line = 0; i < text.length; i++) {
      if (text[i] === "\n") ours.push(++line);
      else if (text[i] === "\r" && text[i + 1] !== "\n") ours.push(line);
    }
    // `changed` counts lines at `\n`, as these do only without a lone `\r`; with one, no
    // clamp, as before reading it so.
    const read = namingLines(text.replace(/\r\n?/g, "\n"), from, names, depth, inherited, liberal, gone, /\r(?!\n)/.test(text) ? 0 : changed);
    return new Set([...read].map((l) => ours[l]!));
  }
  // Destinations and URLs into the repo first, even with nothing hidden: one that names
  // no page fails closed. A srcdoc is a document of its own, with its parent's bases.
  const bases = [...inherited, ...basesIn(text)];
  // A srcdoc is HTML: there only an attribute is a link.
  // `liberal`: every route naming nothing fails closed, as if each were a link.
  const links = depth === 0 ? linkPaths(text) : new Set<string>();
  const ds = destinations(text);
  const marked = destinationLines(text, ds, from, names, bases, liberal ? undefined : links);
  const lines = text.split("\n");
  // CommonMark ends a line at a lone `\r` too, and the sweep's lines end only at `\n`, so with
  // one its blocks' lines aren't the sweep's (Codex, on the block clamp: a block's first line
  // came out late, inside a label). There it takes its lines as it did before the clamp.
  const block = once(() => blockStarts(text, lines, /\r(?!\n)/.test(text) ? 0 : changed));
  const loose = once(() => looseLines(lines, block));
  for (const l of repoUrlLines(text, names, loose, liberal ? undefined : depth === 0 ? links : new Set())) marked.add(l);
  for (const l of srcdocLines(text, depth, (doc) => namingLines(doc, from, names, depth + 1, bases).size > 0)) marked.add(l);
  if (!names.names.size) return withLinked(text, marked, gone, ds);
  const fromKey = fold(from);
  // Read with CommonMark's escapes and without (as raw HTML reads `\`); the same text
  // when there's no backslash, and as written when there's nothing to decode at all.
  const encoded = ENCODED.test(text);
  const read: ReadLines = new Map();
  for (const escapes of text.includes("\\") ? [true, false] : [true]) {
    scan(encoded ? readerView(lines, false, escapes, false, false, false, read) : plainView(lines, false), fromKey, names, marked, block());
    scan(encoded ? readerView(lines, true, escapes) : plainView(lines, true), fromKey, names, marked, block());
    // Joined again with every line as written: inside a value broken across lines, what
    // looks like a list marker is part of it (`href="../x/` then `1. secret.md">`).
    scan(encoded ? readerView(lines, true, escapes, false, true) : plainView(lines, true, false, true), fromKey, names, marked, block());
  }
  // As written, but for what renders as nothing: a mark beside that may show, though `unmark` pairs it
  // (`a~~ b~~c~~x/y<b></b>.md, then a~~`). With no mark, that's the reading as rendered, below.
  if (/[<\]]/.test(text) && MARKED.test(text)) for (const show of shows(text, untagged)) scan(encoded ? readerView(lines, false, true, show, false, false, read) : plainView(lines, false, show), fromKey, names, marked, block());
  // As rendered prose: markup inside a path (`team/**secret.md**`) is gone on screen.
  if (names.rendered) {
    for (const show of renderings(text)) scan(encoded ? readerView(lines, false, true, show, false, false, read) : plainView(lines, false, show), foldRendered(from), names.rendered, marked, block());
  }
  // And with no mark at all, paired or not, a `_` gone only where it may be one.
  for (const { bare, only } of bareReadings(names, lines, loose)) {
    for (const shown of bareRenderings(text, bare.marks)) {
      const show = (l: string) => bare.strip(shown(l));
      // Those decoded (`&#42;`, `%2A`) show, and are the name's own: gone too, as from the names.
      scan(encoded ? readerView(lines, false, true, show, false, false, read, bare.marks) : plainView(lines, false, show), bare.fold(from), bare, marked, block(), only);
    }
  }
  return withLinked(text, marked, gone, ds);
}

/**
 * The lines of `text` where `find`, run over each view the sweep reads (as prose and
 * joined, with and without CommonMark's escapes, as rendered, and with no marks), reports a span. For
 * names that aren't paths: a mirrored page's id, say. `opaque`, where a character was
 * decoded from percent-encoding, and `wide`, what a SUB stands for (`View`). The lines that go with them are `withLinked`'s.
 */
export function linesWhere(text: string, find: (view: string, cased: string, opaque: readonly number[], wide: (k: number) => string | undefined) => Iterable<[number, number]>, depth = 0, inherited: string[] = []): Set<number> {
  const marked = new Set<number>();
  const lines = text.split("\n");
  const encoded = ENCODED.test(text);
  const views: View[] = [];
  const read: ReadLines = new Map();
  // And again with HTML's legacy names decoded, where the text holds one: raw HTML's text reads
  // `&ordf` as `ª`, where markdown and an attribute before a letter read it as written.
  for (const legacy of encoded && holdsLegacy(text) ? [false, true] : [false]) {
    for (const escapes of text.includes("\\") ? [true, false] : [true]) {
      views.push(encoded ? readerView(lines, false, escapes, false, false, legacy, read) : plainView(lines, false));
      views.push(encoded ? readerView(lines, true, escapes, false, false, legacy) : plainView(lines, true));
      views.push(encoded ? readerView(lines, true, escapes, false, true, legacy) : plainView(lines, true, false, true));
    }
    // As rendered, and with no mark at all (`unmarked`), as `namingLines` reads a path.
    for (const show of [...renderings(text), ...bareRenderings(text, MARKS).map((shown): Show => (l) => unmarked(shown(l)))]) views.push(encoded ? readerView(lines, false, true, show, false, legacy, read) : plainView(lines, false, show));
  }
  for (const v of views) for (const [i, j] of find(v.text, v.cased, v.opaque, v.wide)) for (let l = v.lineOf(i); l <= v.lineOf(Math.max(i, j - 1)); l++) marked.add(l);
  // A destination resolved against a `<base href>` (a relative `pages/900` under a wiki's
  // space URL), and a srcdoc as a document of its own, with its parent's bases.
  const bases = [...inherited, ...basesIn(text)];
  if (bases.length) {
    // Merged before they're marked: an anchor's lines may run to the end (Codex: a run of them
    // was quadratic).
    const spans: [number, number][] = [];
    for (const d of destinations(text)) {
      for (const b of bases) {
        const r = againstBase(b, d.dest, d.html, ".knowledge/x.md");
        if (r === undefined) continue;
        // Decoded, as the views are, with what it decoded said: a server reads `%2F` as a `/`.
        const v = ENCODED.test(r) ? readerView([r], true, false, false, true) : plainView([r], true, false, true);
        if ([...find(v.text, v.cased, v.opaque, v.wide)].length) spans.push(d.lines);
      }
    }
    markMerged(spans, marked);
  }
  for (const l of srcdocLines(text, depth, (doc) => linesWhere(doc, find, depth + 1, bases).size > 0)) marked.add(l);
  return marked;
}

/**
 * `text` with each line in `lines` replaced by its container markers and `placeholder`; a table's row, by a row
 * of it (`tableRows`), and a header row by one of as many cells, or its table would be none.
 */
export function replaceLines(text: string, lines: Set<number>, placeholder: string): string {
  if (!lines.size) return text;
  const rows = tableRows(text);
  let holds = false; // whether the table a row is in does: not with its delimiter row gone
  return text
    .split("\n")
    .map((l, i) => {
      const cells = rows.get(i);
      if (cells) holds = !lines.has(i + 1);
      if (!lines.has(i)) return l;
      return `${CONTAINER.exec(l)![0]}${cells === undefined || !holds ? placeholder : `| ${placeholder} |${" |".repeat(Math.max(0, cells - 1))}`}`;
    })
    .join("\n");
}
