import type { MirrorPage } from "./mirror-view.js";
import type { Page, Repo } from "./repo.js";
import { ACL_INTERNAL } from "./schema.js";
import { blockLines, closedInAnchor, closersRendering, cutKeepingReading, definitionsIn, destinationHides, gfmTableLines, inPlaceAt, linkPaths, normalLabel, namingLines, type PageNames, pageNames, paragraphStarts, movedLines, replaceLines, withinBlocks } from "./references.js";

/**
 * Who is calling. In GitHub mode this comes from the caller's own token, so GitHub's
 * permissions are the ACL; in local mode (no github.repo) the filesystem is.
 */
export interface Identity {
  mode: "github" | "local";
  login: string | null;
  /** On a team server, the person's GitHub account id: a login can pass to someone else, an id can't. */
  userId?: number;
  /** In GitHub mode, the id of the caller's own account, for the same reason. `userId` stays a team server's: the web app is handed it. */
  accountId?: number;
  /**
   * On a team server, the caller's teams that nothing but comments names now: a page's old audience,
   * once it's opened to more people. Read by the comment tools alone (`commentReader`), so what an
   * agent is answered never depends on them.
   */
  commentTeams?: ReadonlySet<string>;
  /** Team slugs (lowercase) in the configured org. */
  teams: ReadonlySet<string>;
  repoAccess: boolean;
  /** Push access to the knowledge repo: required to open PRs from a branch. */
  canWrite: boolean;
  /**
   * GitHub can't be reached, and the team chose to have internal pages answered meanwhile
   * (`policy.github_unreachable`): the caller is taken for a reader on no team, since this time. Only
   * `IdentityProvider.get` gives one, never `fresh`, so no write has it.
   */
  unconfirmed?: { since: string };
  /**
   * On a team server, someone with no GitHub account, let in by its admin by name (team/people.ts): `login` is
   * null, and they're on no team and can't write. They have no clone, so no rule may lean on their having one,
   * and only the tools marked for them answer (`ToolSpec.guest`).
   */
  guest?: { id: string; name: string };
}

export function canSee(page: Pick<Page, "acl">, who: Identity): boolean {
  if (!who.repoAccess) return false;
  const acl = page.acl.toLowerCase();
  return acl === ACL_INTERNAL || who.teams.has(acl);
}

/** The ONLY way tools obtain pages. Everything downstream works on this filtered list. */
export function visiblePages(repo: Repo, who: Identity): Page[] {
  return repo.pages.filter((p) => canSee(p, who));
}

/**
 * `repo` as though the pages `who` can't see weren't there, nor the files that aren't valid pages: what's asked of it
 * can't be answered by whether one is. For what a guest types, who has no clone to have known from.
 */
export function onlyVisible(repo: Repo, who: Identity): Repo {
  const seen = (pages: ReadonlyMap<string, Page>) => new Map([...pages].filter(([, p]) => canSee(p, who)));
  return { ...repo, pages: visiblePages(repo, who), invalid: [], byId: seen(repo.byId), byPath: seen(repo.byPath) };
}

/** The mirrored pages `who` may see: the same rule as pages, on each space's `acl`. */
export function visibleMirror(mirror: readonly MirrorPage[], who: Identity): MirrorPage[] {
  return mirror.filter((m) => canSee(m, who));
}

export const RESTRICTED = "[restricted page]";
// Every span is bounded, and link text stops at a `[` (nested brackets are the sweep's):
// otherwise `[a` repeated (no `]`) made each `[` scan on, 1 s for 64 KB unbounded and
// still 270 ms on CI bounded. Longer link text or titles are left to the sweep after. A
// title reads escapes, as CommonMark's does: read to an escaped quote, the rest stayed as
// text (code review: `"Rotation \"`, then `policy"` on the next line).
const TITLE = String.raw`(?:\s+(?:"(?:[^"\\]|\\[^]){0,999}"|'(?:[^'\\]|\\[^]){0,999}'|\((?:[^()\\]|\\[^]){0,999}\)))?`;
// The destination is matched once, in a lookahead, and never given back character by
// character: `[a](` repeated made each one retry 2,000 lengths. And it stops where it
// can't go on: an angle one at `<` (CommonMark), a plain one at `[` (rare in a real
// destination; the sweep after still reads one). A plain one holds parentheses in pairs,
// one deep, as CommonMark's does: read to `(old)`'s `)`, the rest stayed, a title too.
const INLINE = new RegExp(String.raw`!?\[([^\][]{0,999})\]\(\s*(?=(<[^<>\n]{0,999}>|(?:[^()\s[]|\([^()\s[]{0,999}\)){1,2000}))\2${TITLE}\s*\)`, "g");
// What that can't read (an escaped parenthesis, or two deep) is read as before, unpaired:
// left to the sweep, which takes a link's lines from its destination, not from its text,
// `![Secret\nlabel](….md#a\()` kept `![Secret` (code review).
const INLINE_UNPAIRED = new RegExp(String.raw`!?\[([^\][]{0,999})\]\(\s*(?=(<[^<>\n]{0,999}>|[^)\s[]{1,2000}))\2${TITLE}\s*\)`, "g");
// And a lone `-` on the line after, which goes with it (see `redactLinks`).
const REF_DEF = new RegExp(String.raw`^ {0,3}\[([^\][\n]{1,999})\]:[ \t]*(?=(<[^<>\n]{0,999}>|\S{1,2000}))\2${TITLE}[ \t]*$((?:\r\n?|\n) {0,3}-[ \t]*$)?`, "gm");
// What may start a title on the line after a definition.
const NEXT_TITLE = /(?:\r\n?|\n)[ \t]*["'(]/y;
// An anchor's opening tag, and its quoted href. Read in two steps, linear: one regex for
// the whole anchor backtracked between its parts (16 KB of `<a href="x">` took 1.7 s).
const A_OPEN = /<a\b[^<>]{0,999}>/gi;
// On one line: a value broken across lines (behind quote markers, say) is the sweep's.
const A_HREF = /\bhref\s*=\s*(?:"([^"\n]*)"|'([^'\n]*)')/i;
const A_CLOSE = /<\/a\s*>/i;

/**
 * Is a link destination a page the caller may not see? Read as the URL it becomes:
 * escapes, character references and percent-encoding decoded, `\\` as `/`, query and
 * fragment cut, relative or root-relative. A URL counts when it ends with a hidden page's
 * path. Anything under the knowledge root that is not a loadable page fails closed: an
 * invalid page has no trustworthy ACL.
 */
function hidesPage(dest: string, fromPath: string, repo: Repo, who: Identity, html = false, links?: ReadonlySet<string>): boolean {
  return destinationHides(dest, fromPath, namesFor(repo, who), html, links);
}

/**
 * Rewrite every link to a page the caller cannot see, so a visible page (say the root
 * index) never reveals a hidden page's title or path: inline links and images, angle
 * destinations, reference-style links (full, collapsed and shortcut) with their
 * definitions, and HTML anchors.
 */
export function redactLinks(body: string, fromPath: string, repo: Repo, who: Identity): string {
  // A route naming nothing fails closed where CommonMark reads a link (references.ts).
  const links = linkPaths(body);
  const hidden = (dest: string) => hidesPage(dest, fromPath, repo, who, false, links);

  // Reference definitions first: remember which labels point at hidden pages.
  const defined = hiddenDefinitions(body, hidden);
  const hiddenLabels = new Set(defined.labels.map((l) => l.trim().toLowerCase()));
  let out = defined.text;
  // The lines the passes below leave the sweep to take with its own (`inPlaceSpans`).
  const owed = new Set<number>();
  if (hiddenLabels.size) {
    // [text][label], [label][] and the shortcut form [label].
    out = inPlace(out, /\[([^\][]{0,999})\]\[([^\][]{0,999})\]/g, (m) => hiddenLabels.has((m[2] || m[1]!).trim().toLowerCase()), hiddenLabels, RESTRICTED, owed);
    // Not a label right after a `]`: that's a full reference whose text the form above
    // couldn't read (it holds brackets: merge gate, PR 53, round 3), and the label alone
    // would leave its text. The sweep takes those lines whole.
    out = inPlace(out, /(?<!\])\[([^\][]{1,999})\](?![(\[:])/g, (m) => hiddenLabels.has(m[1]!.trim().toLowerCase()), hiddenLabels, RESTRICTED, owed);
  }
  // Read with the labels the first pass took the definitions of: without them, a reference the
  // forms above can't read (`[a [b [c]]][ref]`) reads as text, and a link right after it
  // (`[ref](…)`) took its label with it in place, leaving its text (self-review).
  for (const form of [INLINE, INLINE_UNPAIRED]) out = inPlace(out, form, (m) => hidden(m[2]!), hiddenLabels, RESTRICTED, owed);
  out = redactAnchors(out, (href) => hidesPage(href, fromPath, repo, who, true), RESTRICTED, owed);
  // The passes above keep the rest of a line, but read only the common forms. The sweep
  // after them fails closed: a line that still names a hidden page, in any form a reader
  // resolves, goes whole (references.ts).
  // The labels the first pass took the definitions of: the sweep takes their references,
  // which the forms above miss (`[ref]:` that can't start a definition is one).
  // The first line the passes above changed: below it the sweep marks as it always did, as
  // their changes can leave a link's label, or hide a reference, a block above (references.ts).
  let at = 0;
  while (at < out.length && out[at] === body[at]) at++;
  const changed = at === out.length && at === body.length ? Infinity : out.slice(0, at).split("\n").length - 1;
  return untilStable(out, redactionSweep(fromPath, repo, who, new Set(hiddenLabels), changed, owed));
}

/**
 * `text` without the reference definitions whose destination `hidden` refuses, and their
 * labels as written: the first pass, for repo pages and mirrored pages alike. Only the
 * common form, which it takes in place: at the top level, in effect, its title read. Any
 * other is left whole for the sweep after, which takes its lines, its title's and its
 * references'.
 */
export function hiddenDefinitions(text: string, hidden: (dest: string) => boolean, placeholder = RESTRICTED): { text: string; labels: string[] } {
  const labels: string[] = [];
  // Only the definition CommonMark puts in effect for a label (code review, round 9): a
  // `]:` inside a paragraph defines nothing, and is left for the sweep.
  const defs = definitionsIn(text);
  // Where CommonMark's paragraphs start, and each line's end: read once, if a definition goes.
  let read: { lines: Set<number>; ends: number[] } | undefined;
  const paragraphs = () => (read ??= { lines: paragraphStarts(text), ends: [...text.matchAll(/\r\n?|\n/g)].map((m) => m.index) });
  const out = text.replace(REF_DEF, (whole, label: string, dest: string, dash: string | undefined, at: number) => {
    if (!hidden(dest)) return whole;
    // A title on the next line this can't read (an escaped quote, a long one) would stay as
    // text: the sweep reads it, and takes it with the definition. (A lone `-` is none.)
    NEXT_TITLE.lastIndex = at + whole.length;
    if (dash === undefined && NEXT_TITLE.test(text)) return whole;
    const inEffect = defs?.get(normalLabel(label));
    if (defs && (inEffect === undefined || !hidden(inEffect))) return whole;
    labels.push(label);
    // Left blank, the line would end the paragraph the definition starts, and the line
    // after could start a block of its own: an `<img>` alone starts an HTML block, and the
    // references after it would read as raw HTML to the sweep but not to a reader (ACL
    // fuzz, seed 85). The placeholder keeps the paragraph going.
    const indent = /^ */.exec(whole)![0];
    // A lone `-` after it can't be kept: left blank, it starts an empty list item, and after
    // the placeholder it underlines a heading, so either way the `<img>` starts the block.
    if (dash !== undefined) return `${indent}${placeholder}${dash.replace(/-[ \t]*$/, placeholder)}`;
    return goesOn(text, at + whole.length, paragraphs) ? `${indent}${placeholder}` : "";
  });
  return { text: out, labels };
}

/**
 * `text` with each match of `re` (global) that `hides` as the placeholder, where CommonMark
 * reads a link starting at its `[`, or none around it (`inPlaceAt`; `labels`, those of the
 * references it reads, whose definitions went), and the cut leaves what the sweep reads as it
 * was (`inPlaceSpans`). Any other match is a link's whose label starts further back, say: taken
 * from its `[`, the label before it stayed. It's left whole for the sweep, and its block owed to
 * it (`owed`, `inPlaceSpans`).
 */
export function inPlace(text: string, re: RegExp, hides: (m: RegExpExecArray) => boolean, labels: Iterable<string> = [], placeholder = RESTRICTED, owed?: Set<number>): string {
  return inPlaceSpans(text, [...text.matchAll(re)].filter(hides).map((m): [number, number] => [m.index, m.index + m[0].length]), labels, placeholder, false, owed);
}

/**
 * `inPlace`, for links already found: each of `spans` (`[start, end)`, in order, apart) a link's,
 * from its `[` or `!`. With `whole`, each is taken only where it's the whole link (`inPlaceAt`'s
 * `ends`): its `[` was paired, not matched as a link's.
 *
 * `owed`, lines of `text` the sweep is to take with its own, moved to the lines of what this
 * returns; and with them the leaf blocks of the spans `inPlaceAt` refuses (a code span's `[`, say,
 * which a longer link holds). Such a block once went whole by a marker cut in place, which changed
 * what the sweep read; but its going whole covered what the sweep under-reads in it (a raw
 * `<xmp>`, an anchor never closed, a `</a>` in code: left out, `Tok7` on its next line stayed).
 * Handed over as lines, it goes whole and nothing changes what the sweep reads.
 */
export function inPlaceSpans(text: string, spans: [number, number][], labels: Iterable<string> = [], placeholder = RESTRICTED, whole = false, owed?: Set<number>): string {
  // Only where the cut leaves what the sweep reads as it was: its blocks, and the tags and links
  // it reads (`withinBlocks`, `cutKeepingReading`). Any other is left whole, for the sweep, which
  // reads them all.
  const within = withinBlocks(text, spans);
  const kept = spans.filter((_, i) => within[i]);
  if (!kept.length) return text;
  const start = ([i]: [number, number]) => i + (text[i] === "!" ? 1 : 0);
  // One holding a tag only where CommonMark reads it as a whole link, from its `[` to its end,
  // holding only tags its `</a>` closes (`inPlaceAt`). Where no link holds that `[`, or the link
  // it starts ends further on (past a `\]`), or holds an `<object>`, the tag is a browser's: an
  // anchor's text runs on (`` `[` <a href=…>Tok6](…) ``, a quote, then `Tok7</a>`; or after
  // `](<`), and with its tag cut, no pass after read it.
  const tagged = kept.filter(([s, e]) => TAG_START.test(text.slice(s, e)));
  const ends = new Map((whole ? kept : tagged).map((s) => [start(s), s[1]]));
  const ok = inPlaceAt(text, kept.map(start), labels, ends.size ? ends : undefined, new Set(tagged.map(start)));
  // Nor an image holding one: it writes no `</a>`, and commonmark.js writes its tags raw into its
  // `alt="…"`, where a `"` in one ends the value, and an anchor after it renders, its text running
  // on past the image (`![<span title="q"><a href=…>Tok6 ](…)`, then `Tok7 </a>`). Nor a link
  // holding one: a value its alt opens may hold the link's `</a>` (`[Tok6 ![<b c='" x='>](…)](…)`,
  // then `' x>`, a blank line and `Tok7`), and the anchor runs on.
  for (const [s, e] of tagged) {
    if (text[s] === "!") ok.delete(s + 1);
    else if (text.slice(s, e).includes("![")) ok.delete(s);
  }
  if (owed) for (const l of blockLines(text, kept.filter((s) => !ok.has(start(s))).map(([s]) => s))) owed.add(l);
  return cutOwing(text, kept.filter((s) => ok.has(start(s))).map(([s, e]): [number, number, string] => [s, e, placeholder]), owed);
}

/** `cutKeepingReading`, `owed` (lines of `text`) moved to the lines of what it returns. */
function cutOwing(text: string, cuts: [number, number, string][], owed?: Set<number>): string {
  const out = cutKeepingReading(text, cuts);
  if (out === undefined || out === text) return text;
  if (owed?.size) {
    const moved = movedLines(text, cuts);
    const lines = [...owed];
    owed.clear();
    for (const l of lines) owed.add(moved[l] ?? l);
  }
  return out;
}
// Where a browser starts a tag, or an end tag.
const TAG_START = /<\/?[A-Za-z]/;

/** One pass of the sweep for `who` on page `fromPath`: `liberal`, every route naming nothing fails closed, a link or not. */
export function redactionSweep(fromPath: string, repo: Repo, who: Identity, gone = new Set<string>(), changed = Infinity, owed: ReadonlySet<number> = new Set()): (text: string, liberal: boolean) => string {
  const names = namesFor(repo, who);
  // `gone`: the labels the first pass took the definitions of, whose references each pass
  // takes too.
  // `changed`: the first line the pass in place changed (`namingLines`).
  // `owed`: the lines the pass in place left it to take (`inPlaceSpans`), with its own.
  return (text, liberal) => replaceLines(text, new Set([...namingLines(text, fromPath, names, 0, [], liberal, gone, changed), ...owed]), RESTRICTED);
}

/**
 * `sweep` run until it changes nothing. Replacing a line can change what the rest means (a
 * fence gone, code is markdown, and its links are links), so a pass can leave work for the
 * next. Past `passes`, one last `liberal` pass, where every route naming nothing fails
 * closed, ends it.
 */
export function untilStable(text: string, sweep: (text: string, liberal: boolean) => string, passes = 3): string {
  for (let pass = 1; ; pass++) {
    const next = sweep(text, pass > passes);
    if (next === text || pass > passes) return next;
    text = next;
  }
}

/**
 * Whether the line after offset `end` (a definition's end) goes on with its paragraph: where
 * CommonMark's paragraph starts, past the definitions it began with. Not where another
 * definition follows, however it's written (Codex, rounds 6 and 10: read by a pattern, one
 * whose label wraps, or one indented four spaces, got the placeholder above it, which made it
 * no definition, and its label stayed), nor a blank line or a block of its own. Under a
 * setext-shaped line, CommonMark's paragraph starts at the definition, so it's left blank.
 */
function goesOn(text: string, end: number, starts: () => { lines: Set<number>; ends: number[] }): boolean {
  const { lines, ends } = starts();
  // The line `end` stands on, CommonMark's (a lone `\r` ends one too), by binary search.
  let [lo, hi] = [0, ends.length];
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (ends[mid]! < end) lo = mid + 1;
    else hi = mid;
  }
  return lines.has(lo + 1);
}

/**
 * Each `<a href="…">…</a>` whose href is hidden, as the placeholder (its `</a>` within 4,000
 * characters), where the cut leaves what the sweep reads as it was (`withinBlocks`,
 * `cutKeepingReading`): not from a tag in a fence to a `</a>` in the prose after, nor through
 * the `</a>` an anchor left whole ends at, whose text the sweep then read no further than its
 * tag (`Tok7` after a quote stayed). And only where that `</a>` ends it: one a browser reads as
 * its end (`closersRendering`: not one in code, a comment, a value, an image's destination or
 * description, or after a `\`, nor `</a` and a no-break space, past each of which the anchor's
 * text runs on), its text holding only whole tags it closes (`closedInAnchor`), and none of it on
 * a line a GFM table may hold (`gfmTableLines`: a cell's marker hides the anchor from a `</a>` in
 * it, and one in the header row from the line before is none to GFM). Any other is the sweep's,
 * which still reads the tag.
 */
export function redactAnchors(text: string, hidden: (href: string) => boolean, placeholder = RESTRICTED, owed?: Set<number>): string {
  const found: [number, number, number][] = [];
  let at = 0;
  // Not one after an `<svg>` or `<math>`, as written: there an `<a>` is foreign, a link or anchor
  // in it nests, and the first `</a>` closes that, not it. The sweep reads such an anchor.
  const foreign = text.search(/<(?:svg|math)[\t\n\f\r />]/i);
  // (Read once, where an anchor asks.)
  let tables: { read: ReturnType<typeof gfmTableLines> } | undefined;
  for (const m of text.matchAll(A_OPEN)) {
    if (m.index < at || (foreign >= 0 && m.index > foreign)) continue;
    const href = A_HREF.exec(m[0]);
    if (!href || !hidden(href[1] ?? href[2]!)) continue;
    const after = m.index + m[0].length;
    const close = A_CLOSE.exec(text.slice(after, after + 4000));
    if (!close) continue; // the sweep after still reads the tag
    // And only where that `</a>` ends it (`closedInAnchor`): after an `<object>`, it ends nothing.
    if (!closedInAnchor(text.slice(after, after + close.index))) continue;
    if ((tables ??= { read: gfmTableLines(text) }).read?.held(m.index, after + close.index + close[0].length - 1)) continue;
    found.push([m.index, (at = after + close.index + close[0].length), after + close.index]);
  }
  // Each `</a>` asked at once: a parse for all.
  const closing = found.length ? closersRendering(text, found.map(([, , c]) => c)) : new Set<number>();
  const ending = found.filter(([, , c]) => closing.has(c)).map(([s, e]): [number, number] => [s, e]);
  const within = withinBlocks(text, ending);
  return cutOwing(text, ending.filter((_, i) => within[i]).map(([s, e]): [number, number, string] => [s, e, placeholder]), owed);
}

// Per repo (a reload makes a new one) and per audience: the teams decide what's hidden.
const NAMES = new WeakMap<Repo, Map<string, PageNames>>();
function namesFor(repo: Repo, who: Identity): PageNames {
  const key = `${who.repoAccess}:${[...who.teams].sort().join(",")}`;
  let byAudience = NAMES.get(repo);
  if (!byAudience) NAMES.set(repo, (byAudience = new Map()));
  let names = byAudience.get(key);
  if (!names) byAudience.set(key, (names = pageNames(repo, (p) => !canSee(p, who))));
  return names;
}
