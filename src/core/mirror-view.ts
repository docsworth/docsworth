import { createHash } from "node:crypto";
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { isAbsolute, join, posix, relative, resolve } from "node:path";
import { hiddenDefinitions, inPlace, inPlaceSpans, redactAnchors } from "./acl.js";
import { stateDir } from "./audit-log.js";
import { splitFrontmatter } from "./frontmatter.js";
import { decodedUrl, decodeText, type Destination, leafBlocks, linkReadings, linesWhere, markMerged, nonceFor, percentDecoded, replaceLines, tagDestinations, tagReadings, tagsAround, textLine, URL_ATTRIBUTES, withLinked } from "./references.js";
import { logToStderr } from "./printable.js";

// Reading the mirror cache (v0.2 L2). The connectors that write it are Docsworth pro's;
// reading it is core, so the MCP server can serve mirrored pages as
// context without the proprietary tier. A file counts as mirror output only while a
// record in this user's state directory (outside the repo, so a checkout can't forge
// it) says one of their runs wrote it, with exactly this content.

/** Every source a mirror run writes, one directory each under mirror.out_dir. */
export const MIRROR_SOURCES = ["confluence", "notion"] as const;
export type MirrorSource = (typeof MIRROR_SOURCES)[number];

/** One page read from a source wiki, already converted to markdown. */
export interface MirrorPage {
  /** Stable mirror id: `mirror:<source>:<space>:<native id>`. */
  id: string;
  source: MirrorSource;
  native_id: string;
  space: string;
  title: string;
  url: string;
  markdown: string;
  created: string;
  last_edited: string;
  /** Total versions when the source exposes it (Confluence); null otherwise (Notion). */
  versions: number | null;
  /** Team named by a `team-<slug>`/`owner-<slug>` label or Owner/Team property. */
  owner_team: string | null;
  labels: string[];
  acl: string;
  /** Titles or native ids of pages this page links to, for inbound-link counts. */
  links_to: string[];
}

export const sha256 = (s: string | Buffer) => createHash("sha256").update(s).digest("hex");

/** The directory's canonical path, so /var/… and /private/var/… (macOS) name one record. */
export const canonicalDir = (dir: string) => (existsSync(dir) ? realpathSync(dir) : resolve(dir));

/** Where the record of a space's mirror output lives, in this user's state directory. */
export function mirrorRecordPath(repoRoot: string, spaceDir: string): string {
  return join(stateDir(repoRoot), "mirror", `${sha256(canonicalDir(spaceDir)).slice(0, 24)}.json`);
}

/** name → sha256 of what the run wrote, or null when no run of this user's wrote there. */
export function readOwned(repoRoot: string, spaceDir: string): Map<string, string> | null {
  const p = mirrorRecordPath(repoRoot, spaceDir);
  if (!existsSync(p)) return null;
  try {
    const r = JSON.parse(readFileSync(p, "utf8")) as { dir?: unknown; files?: Record<string, unknown> };
    if (r.dir !== canonicalDir(spaceDir) || !r.files || typeof r.files !== "object") return null;
    return new Map(Object.entries(r.files).filter((e): e is [string, string] => typeof e[1] === "string" && /^[a-z0-9_][a-z0-9._-]*$/i.test(e[0]) && !/^\.\.?$/.test(e[0])));
  } catch {
    return null;
  }
}

/** existsSync follows symlinks; a dangling one still has to be seen. */
export function lstatExists(p: string): boolean {
  try {
    lstatSync(p);
    return true;
  } catch {
    return false;
  }
}

/**
 * The files in a space that one of this user's mirror runs wrote and that still hold
 * exactly what it wrote. The record lives in the user's state directory (ownership.ts),
 * so nothing a checkout contains can make a file count as mirror output.
 */
export function ownedFiles(repoRoot: string, spaceDir: string): string[] {
  const owned = readOwned(repoRoot, spaceDir);
  if (!owned) return [];
  return [...owned]
    .filter(([name, hash]) => {
      const p = join(spaceDir, name);
      if (!lstatExists(p)) return false;
      const st = lstatSync(p);
      return st.isFile() && sha256(readFileSync(p)) === hash;
    })
    .map(([name]) => name);
}

/** The owned files of every space under out_dir (see ownedFiles). */
/** Every space directory under out_dir: real directories only, never through a symlink. */
function spaceDirs(outDir: string): string[] {
  if (!lstatExists(outDir) || lstatSync(outDir).isSymbolicLink()) return [];
  const out: string[] = [];
  for (const source of MIRROR_SOURCES) {
    const sdir = join(outDir, source);
    if (!lstatExists(sdir) || lstatSync(sdir).isSymbolicLink() || !lstatSync(sdir).isDirectory()) continue;
    for (const space of readdirSync(sdir)) {
      const dir = join(sdir, space);
      const st = lstatSync(dir);
      if (!st.isSymbolicLink() && st.isDirectory()) out.push(dir);
    }
  }
  return out;
}

export function ownedSpaceFiles(outDir: string, repoRoot: string): { dir: string; files: string[] }[] {
  return spaceDirs(outDir).map((dir) => ({ dir, files: ownedFiles(repoRoot, dir) }));
}

/** Every mirrored page this user's runs wrote and that's unchanged since (never a planted file). */
/** Where each loaded page came from, and what that file held when it was read. */
const SOURCES = new WeakMap<MirrorPage, { file: string; sha: string }>();

export function loadMirror(outDir: string, repoRoot: string): MirrorPage[] {
  const out: MirrorPage[] = [];
  for (const dir of spaceDirs(outDir)) {
    const owned = readOwned(repoRoot, dir);
    if (!owned) continue;
    for (const [f, hash] of owned) {
      if (!f.endsWith(".md")) continue;
      // Read once, and check that same content: checking one read and parsing another
      // would let a file swapped in between pass as owned.
      const file = join(dir, f);
      let raw: Buffer;
      try {
        if (!lstatSync(file).isFile()) continue;
        raw = readFileSync(file);
      } catch {
        continue;
      }
      if (sha256(raw) !== hash) continue;
      const doc = splitFrontmatter(raw.toString("utf8"));
      const meta = doc.data?.mirror as Omit<MirrorPage, "markdown"> | undefined;
      if (!meta?.id) continue;
      const page = { ...meta, markdown: doc.body.trim() };
      SOURCES.set(page, { file, sha: hash });
      out.push(page);
    }
  }
  return out.sort((a, b) => a.id.localeCompare(b.id));
}

/**
 * Whether a loaded page's file still holds what it held when loaded: a server keeps
 * pages in memory, and an owned file edited or deleted since must stop being served.
 */
export function stillOwned(page: MirrorPage): boolean {
  const src = SOURCES.get(page);
  if (!src) return false;
  try {
    return lstatSync(src.file).isFile() && sha256(readFileSync(src.file)) === src.sha;
  } catch {
    return false;
  }
}

/**
 * The mirror the MCP server serves (`mirror.serve: true`): mirror.out_dir, which must
 * resolve inside the repo, read through the ownership records like every other reader.
 * Anything wrong yields an empty mirror and a warning, never a failed search.
 */
export function servedMirror(repoRoot: string, outDir: string, warn: (msg: string) => void = logToStderr): MirrorPage[] {
  const root = canonicalDir(repoRoot);
  const dir = resolve(repoRoot, outDir);
  const real = canonicalDir(dir);
  const rel = relative(root, real);
  if (!rel || rel.startsWith("..") || isAbsolute(rel)) {
    warn(`mirror.out_dir ${outDir} resolves outside the repository; serving no mirrored pages`);
    return [];
  }
  try {
    return loadMirror(dir, repoRoot);
  } catch (err) {
    warn(`couldn't read the mirror at ${outDir} (${(err as Error).message}); serving no mirrored pages`);
    return [];
  }
}

const normUrl = (u: string) => {
  const v = u.trim().replace(/^<|>$/g, "").replace(/[?#].*$/, "");
  return v.slice(0, v.length - tailOf(v, "/").length).toLowerCase();
};

const BARE_URL = /<?\bhttps?:\/\/[^\s<>\]"'`)]+>?/gi;
// And the whole token a URL starts, to whitespace or the end of an autolink: ended at a `'`,
// the rest of a hidden page's slug (its title) stayed (code review, round 13).
const URL_TOKEN = /<?\bhttps?:\/\/[^\s<>]+>?/gi;
// The attributes a URL stands in are the repo sweep's (`URL_ATTRIBUTES`): a list of the
// mirror's own had no `xlink:href` (self-review, round 3). Their values are read as each
// reading reads the tag (`tagReadings`: a quoted value across lines, an unquoted one to
// whitespace or `>`), in sequence, and only inside a tag (code review, rounds 12–15: read by a
// pattern anywhere, a quote left open in prose took the next tag's attribute, `src=` in a
// link's text its `](`, and an attribute's name inside another's value the real one).

/**
 * A URL as its ASCII letters and digits alone, lower case: how the sweep finds a page whose
 * URL holds no id however it's written. Character references and percent-encoding read,
 * a space or parentheses inside, `http` or `https` (code review, rounds 6–8: each spelling
 * the patterns missed). Over-redacts a URL that only extends one.
 */
const skeleton = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, "");
// A full reference, its text holding brackets one deep, and a shortcut one (not right after
// a `]`: that's a full reference whose text the first couldn't read, `[a [b [c]]][ref]`).
const FULL_REFERENCE = /\[((?:\\.|[^\[\]\\]|\[(?:\\.|[^\[\]\\])*\])*)\]\[((?:\\.|[^\[\]\\])*)\]/g;
const SHORTCUT_REFERENCE = /(?<!\])\[((?:\\.|[^\[\]\\])+)\](?![(\[:])/g;

/** How many of `xs` (ascending) are below `k`. */
function below(xs: readonly number[], k: number): number {
  let lo = 0;
  for (let hi = xs.length; lo < hi; ) {
    const mid = (lo + hi) >> 1;
    if (xs[mid]! < k) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/**
 * Where `text`'s lines are, and where each one's paragraph ends (the line before the next
 * blank one), each read with a binary search.
 */
function layout(text: string) {
  const breaks = [...text.matchAll(/\n/g)].map((m) => m.index);
  // Blank: quote markers (each indented three spaces at most) and spaces alone. A line
  // `    >` goes on with the paragraph (self-review).
  const blank = text.split("\n").map((l) => /^(?: {0,3}>)*[ \t]*\r?$/.test(l));
  const ends: number[] = new Array(blank.length);
  for (let n = blank.length - 1; n >= 0; n--) ends[n] = n === blank.length - 1 || blank[n + 1] ? n : ends[n + 1]!;
  return { lineOf: (k: number) => below(breaks, k), paragraphEnd: (line: number) => ends[line] ?? line };
}

/**
 * A mirrored page's text with every link to a mirrored page the caller can't see
 * replaced by `placeholder`: markdown links and bare URLs pointing at it (compared
 * case-insensitively, without query or fragment), and the Confluence form (the
 * converter writes a page link as its title in emphasis; `links_to` names it by title
 * or native id).
 */
/**
 * The page a link names, whatever form it takes: a Confluence page by id (absolute,
 * relative, with or without its title slug, or `viewpage.action?pageId=`), a Notion
 * page by its 32-hex id, and anything else by its normalised URL.
 */
function pageKey(written: string, tiny = true): string {
  // Read as the URL it stands for (code review: `&#32;` for a recorded `%20`).
  return urlKey(decodedUrl(written), tiny);
}

/**
 * The page a URL names (`pageKey`), its references and percent-encoding decoded already. Not
 * a tiny link without `tiny`: a hidden page's own URL is none, and read as one, a URL that
 * holds `/x/` held an id and went unswept (review, round 2).
 */
function urlKey(decoded: string, tiny = true): string {
  // Without the tabs and line breaks a URL parser drops (round 12: `…/pages/900` and a line break).
  const u = decoded
    .replace(/[\t\n\r]/g, "")
    .trim()
    .replace(/^<([^<>]*)>$/, "$1"); // an autolink's
  // An id read through markup characters, which aren't markup in a URL: a link's href shows
  // `/pages/**900**` on hover.
  const ids = u.replace(/[*_~`]+/g, "");
  // The editor's link too (`/pages/edit-v2/900`), and an id with leading zeros (a number to
  // Confluence).
  // (Its zeros taken off after: read by `0*` then `\d+`, a run of them split every way.)
  const confluence = /\/pages\/(?:edit(?:-v\d+)?\/)?(\d+)(?:[/?#]|$)|[?&]pageId=(\d+)/i.exec(ids);
  if (confluence) return `confluence:${(confluence[1] ?? confluence[2]!).replace(/^0+(?=\d)/, "")}`;
  // A Notion id anywhere: in a notion.so or notion.site URL, a relative link, or alone.
  const notion = /(?:^|[/=-])([0-9a-f]{8}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{12})(?:[/?#]|$)/i.exec(ids);
  if (notion) return `notion:${notion[1]!.replace(/-/g, "").toLowerCase()}`;
  // A Confluence page by its space and title, on any host or none. Before a tiny link: a space
  // `X` is no tiny link's `/x/` (review, round 2).
  const display = /\/display\/([^/?#]+)\/([^?#]+)/i.exec(u);
  if (display) return displayKey(display[1]!, display[2]!.slice(0, display[2]!.length - tailOf(display[2]!, "/").length));
  // A tiny link, its id read back (review, round 1: left to the sweep, a `..` in an href went
  // unread). Its case counts, and `_` is one of its letters.
  const short = tiny ? /\/[xX]\/([A-Za-z0-9_-]+)(?:[/?#]|$)/.exec(u) : null;
  const id = short && tinyPage(short[1]!);
  if (id) return `confluence:${id}`;
  return webKey(u) ?? normUrl(u);
}

/**
 * The pages a link names: as written (`pageKey`), and as a browser resolves it, its dot
 * segments resolved (`%2e` a dot) and a `\` a `/` (2026-11-30: `/pages/x/../900` is page 900).
 * Read with CommonMark's escapes (`x/\.\./900`) and without, as in an href (`x\..\900`). And as
 * a server reads the path a browser sends, much as `slashes` reads a repo page's: decoded, then
 * normalized, `//` merged (`x%2F..%2F900`, `x%2F%2F..%2F900`).
 */
function pageKeys(written: string): string[] {
  const read = [decodedUrl(written)];
  for (const escapes of [true, false]) {
    const sent = resolvedUrl(decodeText(written, escapes).replace(/^<([^<>]*)>$/, "$1")); // an autolink's
    if (!sent) continue;
    read.push(percentDecoded(sent.href));
    // Its path alone: a `?` or `#` decoded there is in it (review, round 2).
    read.push(`${sent.protocol}//${sent.host}${posix.normalize(servedPath(sent.pathname))}${percentDecoded(sent.search)}`);
  }
  // Each as a tiny link too, and not: a page whose URL holds `/x/` and no id is read by its URL
  // (review, round 3).
  return read.flatMap((u) => [urlKey(u), urlKey(u, false)]);
}

/**
 * A path as a server decodes it: each escape once, the ASCII ones of a run that isn't UTF-8 too
 * (review, round 2: `x%FF%2F..%2F900` kept its `%2F`).
 */
const servedPath = (path: string) =>
  path.replace(/(?:%[0-9a-f]{2})+/gi, (run) => {
    try {
      return decodeURIComponent(run);
    } catch {
      return run.replace(/%([0-7][0-9a-f])/gi, (_, hex: string) => String.fromCharCode(Number.parseInt(hex, 16)));
    }
  });

/**
 * `u` (its references decoded, its percent-encoding not) as a browser resolves it, by the
 * platform's URL parser (which drops tabs and line breaks). A relative one gets a host that
 * names no page: an id, a Notion id and a `/display/` link name one on any host. Undefined if
 * it isn't a URL.
 */
function resolvedUrl(u: string, base = RELATIVE_BASE): URL | undefined {
  try {
    return new URL(u, base);
  } catch {
    return undefined;
  }
}

/** An absolute URL's host name, or "" if `u` isn't one. */
function hostOf(u: string): string {
  try {
    return new URL(u).hostname;
  } catch {
    return "";
  }
}

/**
 * The end of `s` made of `chars`, read backwards: a pattern anchored at the end reads each
 * start in a run of them to the run's end (self-review: 64 KB of `")` after a URL took seconds).
 */
function tailOf(s: string, chars: string): string {
  let k = s.length;
  while (k > 0 && chars.includes(s[k - 1]!)) k--;
  return s.slice(k);
}

// The characters CommonMark reads as emphasis, strikethrough or code.
const MARKUP = /[*_~`]/;

/** A `/display/<space>/<title>` link's page, as Confluence finds it: case aside, `+` a space (and markup characters aside, as `pageKey` reads them). */
const displayKey = (space: string, title: string) => `display:${space.replace(/[*_~`]+/g, "").toLowerCase()}/${title.replace(/[*_~`]+/g, "").toLowerCase().replace(/[+\s]+/g, " ").trim()}`;

/**
 * A web URL as a browser reads it, from its host on: a default port dropped, dot segments
 * resolved, `\\` a `/`, either scheme. Undefined if it isn't one.
 */
function webKey(u: string): string | undefined {
  if (/^[/\\]{2}/.test(u)) u = `https:${u}`; // scheme-relative: the page's own scheme
  if (!/^https?:/i.test(u)) return undefined;
  try {
    const at = new URL(u);
    // Its path decoded again: the parser encodes what isn't ASCII (`Café`).
    let path = at.pathname;
    try {
      path = decodeURIComponent(path);
    } catch {
      // a malformed escape: as written
    }
    const key = `web:${at.host}${path}`;
    return key.slice(0, key.length - tailOf(key, "/").length).toLowerCase();
  } catch {
    return undefined;
  }
}
const keyOf = (h: MirrorPage) => (h.source === "confluence" ? `confluence:${h.native_id}` : `notion:${h.native_id.replace(/-/g, "").toLowerCase()}`);
// A Confluence page path written out without a scheme: `/wiki/spaces/SEC/pages/900/…`.
// Or the old `viewpage.action?pageId=` form. And a Notion id written bare.
const RELATIVE_PAGE = /(?<![\w/])\/(?:wiki\/)?(?:spaces\/[^\s/)\]]+\/pages\/\d+|pages\/viewpage\.action\?pageId=\d+)[^\s)\]<>"'`]*/gi;
// And the whole token one starts (self-review: cut at a `'`, the rest of its slug stayed).
const RELATIVE_TOKEN = /(?<![\w/])\/(?:wiki\/)?(?:spaces\/[^\s/)\]]+\/pages\/(?:edit(?:-v\d+)?\/)?\d+|pages\/viewpage\.action\?pageId=\d+)[^\s<>]*/gi;
const BARE_NOTION_ID = /(?<![\w-])[0-9a-f]{8}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{12}(?![\w-])/gi;

/** What a page whose URL holds no id is known by, wherever it's written: that URL's letters and digits from its host on (skeleton), where they're enough to name a page. */
export function addressKey(h: MirrorPage): string | null {
  if (!h.url || /^(?:confluence|notion):/.test(pageKey(h.url, false))) return null;
  const key = skeleton((webKey(decodedUrl(h.url)) ?? normUrl(h.url)).replace(/^(?:web:|[a-z][a-z0-9+.-]*:\/\/)/, ""));
  return key.length >= 12 ? key : null;
}

/**
 * `text` with every link to one of `hidden` (mirrored pages the reader can't see)
 * replaced by `placeholder`. For a repo page as much as a mirrored one: a visible page
 * never shows a hidden one's link. `linksTo` adds the Confluence linked-title form.
 */
export function redactHiddenLinks(text: string, hidden: readonly MirrorPage[], placeholder: string, linksTo: readonly string[] = []): string {
  if (!hidden.length) return text;
  // A lone CR is a line ending to CommonMark and none to the passes by line (Codex, round 6:
  // a reference's block went unfound). A CRLF they read already, and stays.
  text = text.replace(/\r(?!\n)/g, "\n");
  const confluencePages = hidden.filter((h) => h.source === "confluence");
  const keys = new Set([...hidden.map(keyOf), ...hidden.map((h) => pageKey(h.url, false)), ...confluencePages.filter((h) => h.space && h.title).map((h) => displayKey(h.space, h.title))]);
  keys.delete(""); // a page with no URL names no empty destination
  // Each URL once: the passes below read a destination again, and each reading parses it.
  const verdicts = new Map<string, boolean>();
  const isHidden = (u: string) => {
    let hides = verdicts.get(u);
    if (hides === undefined) {
      // A sentence's punctuation cut, and with its last dot segment kept: a `..` ends no
      // sentence (review, round 1: `…/x%2F..%2F900/..%2Fz/..` is page 900).
      const readings = new Set([u.slice(0, u.length - tailOf(u, ".,;:!?").length), u.slice(0, u.length - tailOf(u, ",;:!?").length)]);
      verdicts.set(u, (hides = [...readings].some((r) => pageKeys(r).some((k) => keys.has(k)))));
    }
    return hides;
  };
  // Reference-style links first, as for repo pages (acl.ts): a definition pointing at a
  // hidden page goes (title and all), and so does every use of its label (`[text][label]`,
  // `[label][]`, `[label]`). A definition it leaves is the sweep's.
  const norm = (l: string) => l.trim().replace(/\s+/g, " ").toLowerCase();
  const defined = hiddenDefinitions(text, (dest) => isHidden(dest.replace(/^<|>$/g, "")), placeholder);
  const labels = new Set(defined.labels.map(norm));
  let source = defined.text;
  // The lines the passes below leave the sweep to take with its own (`inPlaceSpans`).
  const owed = new Set<number>();
  // In place only where CommonMark reads a link from that `[` (inPlace, as for repo pages: a
  // code span's or a tag's `[` taken for its start left the text before it); any other is left
  // whole for the sweep.
  if (labels.size) {
    const named = (l: string) => labels.has(norm(l));
    source = inPlace(source, FULL_REFERENCE, (m) => named(m[2] || m[1]!), defined.labels, placeholder, owed);
    source = inPlace(source, SHORTCUT_REFERENCE, (m) => named(m[1]!), defined.labels, placeholder, owed);
  }
  // Inline links in place, as `linkReadings` reads them (the repo's sweep's reader): from the
  // `[` their `]` pairs with (a stray `]`'s own: it has no text) to past their `)`, a title and
  // all. Where that `[` starts no link, or without a `)` read, the link is left whole, and its
  // destination too, for the sweep.
  const spans: [number, number][] = [];
  let at = 0;
  const sourceLinks = linkReadings(source);
  // (One read through more openers than the reader reads has no `)` read: `linkReadings`.)
  for (const { place, dest } of sourceLinks) {
    if (!place.inline || place.close === undefined || !isHidden(dest)) continue;
    let start = place.open ?? place.bracket;
    if (source[start - 1] === "!") start--;
    if (start < at) continue;
    spans.push([start, place.close]);
    at = place.close;
  }
  // With the labels the first pass took the definitions of, as for repo pages (`redactLinks`).
  let out = redactAnchors(inPlaceSpans(source, spans, defined.labels, placeholder, true, owed), isHidden, placeholder, owed);
  // The Confluence form, before the lines below are counted: a title may hold a line break.
  const linked = new Set(linksTo);
  const linesBefore = out.split("\n").length;
  for (const h of hidden)
    if (linked.has(h.title) || linked.has(h.native_id))
      for (const mark of ["_", "*"]) out = out.split(`${mark}${h.title}${mark}`).join(placeholder);
  // (A title holding a line break moves the lines owed: then every one goes, as fails closed.)
  const linesAfter = out.split("\n").length;
  if (owed.size && linesAfter !== linesBefore) for (let l = 0; l < linesAfter; l++) owed.add(l);
  const bare = (u: string) => {
    const tail = tailOf(u, ".,;:!?"); // sentence punctuation stays
    return isHidden(u) ? placeholder + tail : u;
  };
  // The whole token first, its closing punctuation kept; then the URL as BARE_URL reads one.
  // A token only its balanced reading hides is marked, and its line goes, as the sweep takes
  // one (`see https://x.io/(a)`): read either way, its URL isn't sure.
  let unsure: string | undefined;
  const token = (u: string) => {
    let tail = tailOf(u, ".,;:!?)]\"'`");
    let body = u.slice(0, u.length - tail.length);
    if (isHidden(body)) return placeholder + tail;
    // Its `)`s that close a `(` in it are its own, as GFM's autolinks read them: cut there, a
    // key too short for the sweep (`https://x.io/(a)`) was none of a hidden page's.
    if (!tail.startsWith(")")) return u;
    for (let open = body.split("(").length - body.split(")").length; open > 0 && tail.startsWith(")"); open--) [body, tail] = [`${body})`, tail.slice(1)];
    return isHidden(body) ? `${(unsure ??= nonceFor(text))}${u}` : u;
  };
  const bareInPlace = (s: string) => s.replace(URL_TOKEN, token).replace(RELATIVE_TOKEN, token).replace(BARE_URL, bare).replace(RELATIVE_PAGE, bare).replace(BARE_NOTION_ID, bare);
  // Not the destination of a definition or a link the passes above left (a definition in a
  // list item, say, or a link whose `)` they didn't read): rewritten, `- [ref]: [restricted
  // page]` defines nothing, and its references and title showed as text. Left whole, its
  // lines go in the sweep, which takes those with it.
  const { lineOf, paragraphEnd } = layout(out);
  // The text these offsets are in: `out` is rewritten below, its lines kept, its offsets not
  // (code review, round 10: a tag read after the bare URL before it went was read askew).
  const read = out;
  const links = read === source ? sourceLinks : linkReadings(read);
  // Its tags and its `</a>`s, read once if a tag is taken.
  let around: ReturnType<typeof tagsAround> | undefined;
  const tags = read.includes("<") ? tagReadings(read) : ([[], []] as ReturnType<typeof tagReadings>);
  const tagAt = (k: number) => (around ??= tagsAround(read, tags))(k);
  // A line's paragraph's end, or its CommonMark block's where that runs on (a `<pre>` through a
  // blank line: code review, round 13).
  let blocks: ReturnType<typeof leafBlocks> | undefined;
  const blocksOf = () => (blocks ??= leafBlocks(read));
  const blockEnd = (l: number) => Math.max(paragraphEnd(l), blocksOf().get(l)?.span[1] ?? l);
  let closes: number[] | undefined;
  const closeAfter = (k: number) => {
    closes ??= [...read.matchAll(/<\/a\s*>/gi)].map((m) => m.index);
    return closes[below(closes, k)];
  };
  // Each one's lines: where its text starts, its destination's, and where it ends (a tag's
  // `>`, an anchor's `</a>`: Codex, round 8, the lines after its URL's stayed).
  const reaches: [() => number, number, number, () => number][] = [];
  // Where each destination stands: a link's or definition's (`at`, its `]`), as the repo's
  // sweep reads them (`linkReadings`), or a tag's attribute's (`at`, the attribute).
  const found: { at: number; start: number; dest: string; link?: Destination }[] = [];
  for (const d of links) found.push({ at: d.place.bracket, start: d.place.start, dest: read.slice(d.place.start, d.place.end), link: d });
  for (const reading of tags) for (const t of reading) for (const a of t.attributes) if (URL_ATTRIBUTES.has(a.name)) found.push({ at: a.at, start: a.start, dest: read.slice(a.start, a.end) });
  found.sort((x, y) => x.start - y.start);
  const taken = new Set<number>(owed);
  let kept = "";
  let from = 0;
  for (const { at, start, dest, link } of found) {
    const line = lineOf(start);
    const last = lineOf(start + dest.length);
    if (link) {
      // A link's or definition's text before it, where the repo's sweep takes it from.
      // To the end where its text keeps it open past its `</a>` (`reach`).
      reaches.push([() => textLine(link, blocksOf()), line, last, () => Math.max(last, link.reach ?? last)]);
    } else {
      // The tag holding it, as a browser reads it (code review, round 12: a `<` in an earlier
      // value was taken for its start): from its `<` to its `>`, an anchor to its `</a>`. A
      // tag still open, or an anchor with no `</a>` within 4,000 characters, to its block's end.
      const end = () => {
        let to = last;
        for (const t of tagAt(at)) {
          // An open tag's end is the text's: its block's instead.
          if (t.open) to = Math.max(to, blockEnd(line));
          else if (t.name !== "a") to = Math.max(to, lineOf(t.end - 1));
          else {
            const close = closeAfter(t.end);
            to = Math.max(to, lineOf(t.end - 1), close !== undefined && close - t.end <= 4000 ? lineOf(close) : blockEnd(line));
          }
        }
        return to;
      };
      reaches.push([() => lineOf(Math.min(at, ...tagAt(at).map((t) => t.at))), line, last, end]);
    }
    // Its reach kept, even inside one taken (self-review: a tag's and a link's overlapping, the
    // second's was dropped, and the link's text with it).
    if (start < from) continue; // the same value in the other reading, or inside one taken
    // Nothing here names a hidden page, read whole or as the bare URLs in it. One read through
    // more openers than the reader reads fails closed, as for repo pages: the openers in it read
    // their destinations only to a space (self-review, round 3).
    if (!link?.holdsMany && !isHidden(dest) && bareInPlace(dest) === dest) continue;
    kept += bareInPlace(read.slice(from, start)) + dest;
    for (let l = lineOf(at); l <= last; l++) taken.add(l);
    from = start + dest.length;
  }
  // And each tag as the repo sweep reads tags, in each join of the lines: a tag across a quote's
  // lines is one there, and none in the text as written, where a marker's `>` ends it (self-
  // review, round 5). Where one names a hidden page, its lines go, an anchor's to its `</a>`.
  for (const d of tagDestinations(read)) if (isHidden(d.dest) || bareInPlace(d.dest) !== d.dest) for (let l = d.lines[0]; l <= d.lines[1]; l++) taken.add(l);
  out = kept + bareInPlace(read.slice(from));
  // The lines of the tokens marked unsure.
  if (unsure && out.includes(unsure)) {
    out.split("\n").forEach((l, i) => l.includes(unsure!) && taken.add(i));
    out = out.replaceAll(unsure, "");
  }
  // Then fail closed, as for repo pages: a line that still names a hidden page's id, in
  // any form a reader decodes (`&#47;`, `%2F`, `\`, a value broken across lines) or a
  // renderer shows (`/pages/**900**`), goes whole (references.ts), and so does a
  // destination's left above. With them go the references and titles of the links on them,
  // and the references of the labels the first pass took the definitions of, which the
  // forms above miss (`[STRASSE]` for `[Straße]`).
  const confluence = new Set(hidden.filter((h) => h.source === "confluence").map((h) => h.native_id));
  const notion = new Set(hidden.filter((h) => h.source === "notion").map((h) => keyOf(h).slice("notion:".length)));
  // A tiny id is base64, so its case counts (`aQ` is page 105, `AQ` page 1): read as written.
  // Built once (code review: built each call, under a `<base>` that was once per destination).
  const tinyWritten = new Set([...confluence].filter((id) => /^\d+$/.test(id)).map(tinyId));
  const tiny = new Set([...tinyWritten].map(tinyKey));
  // A page whose URL holds no id (an old `/display/` one) is read by its URL, decoded too
  // (code review, round 2: `https:&#47;&#47;…` stayed).
  const urlPages = hidden.flatMap((h) => {
    const key = addressKey(h);
    return key === null ? [] : [{ h, key }];
  });
  const byUrl = urlPages.map(({ key }) => key);
  // A Confluence page by its space and title (`/display/SEC/Payroll+key+rotation`), on any
  // host or none: as written, case aside, `+` or a space between its words.
  // Read without markup characters, as `pageKey` reads a link's, and with its brackets or without:
  // the view with no marks has none. What stands between two words is one class, which shares no
  // character with a word: each bracket optional apart backtracked exponentially (Codex). A title
  // of brackets alone keeps them, or it'd be every page's in its space.
  const words = (s: string) => {
    const title = s.replace(/[*_~`]+/g, "").trim();
    const literal = (w: string) => w.replace(/[\\^$.*+?()[\]{}|/]/g, "\\$&");
    if (!/[^+\s[\]]/.test(title)) return title.split(/[+\s]+/).map(literal).join("[+\\s]+");
    // (The last ones gone, the title ends there: `[Key]` is no `Keyring`, nor `Key plan`.)
    const parts = title.split(/([+\s[\]]+)/);
    const between = (gap: string, i: number) =>
      !/[[\]]/.test(gap) ? "[+\\s]+" : /[+\s]/.test(gap) ? "[+\\s[\\]]+" : i === parts.length - 2 ? "(?:[[\\]]+|(?![\\p{L}\\p{N}+]))" : "[[\\]]*";
    return parts.map((part, i) => (i % 2 ? between(part, i) : literal(part))).join("");
  };
  const displayed = confluencePages.filter((h) => h.space && h.title.trim());
  // (Composed, as each reading is.)
  const display = displayed.length ? new RegExp(`/display/(?:${displayed.map((h) => `${words(h.space.normalize("NFC"))}/${words(h.title.normalize("NFC"))}`).join("|")})`, "giu") : undefined;
  const named = function* (view: string, cased: string): Iterable<[number, number]> {
    yield* idSpans(view, cased, confluence, tiny, notion);
    // And with markup characters taken out, which a destination shows as written
    // (`/pages/**900**` on hover). Not a tiny link's: `_` is one of its letters.
    const marked = MARKUP.test(view);
    let bare = view;
    const from: number[] = []; // where each of bare's characters stands in the view
    if (marked) {
      bare = "";
      for (const m of view.matchAll(/[^*_~`]+/g)) {
        bare += m[0];
        for (let k = 0; k < m[0].length; k++) from.push(m.index + k);
      }
    }
    const back = (i: number) => (marked ? from[i]! : i);
    if (marked) for (const [i, j] of idSpans(bare, "", confluence, new Set(), notion)) yield [back(i), back(j - 1) + 1];
    if (display) for (const m of bare.matchAll(display)) yield [back(m.index), back(m.index + m[0].length - 1) + 1];
    if (!byUrl.length) return;
    // The view's letters and digits, and where each stands in it.
    const at: number[] = [];
    let flat = "";
    for (const m of view.matchAll(/[a-z0-9]+/g)) {
      flat += m[0];
      for (let k = 0; k < m[0].length; k++) at.push(m.index + k);
    }
    for (const key of byUrl) for (let i = flat.indexOf(key); i >= 0; i = flat.indexOf(key, i + 1)) yield [at[i]!, at[i + key.length - 1]! + 1];
  };
  // Each view as written, and each URL in it as a browser resolves it, then a server
  // (`resolvedNames`): `/pages/x/../900` is page 900 (2026-11-30), read by the platform's URL parser.
  // Only a run that could name a hidden page is read so: what a URL parser and a server leave of a
  // URL is its own characters, a segment kept whole or dropped (and a default port dropped), so a
  // name's part that no `/` splits is in the run as written, and a URL's letters are there in
  // order. But an address: a parser writes `0xa.0.0.1` as `10.0.0.1`.
  // An address's own letters and digits a parser may write another way, but not those of the path
  // after it: a run that could name such a page holds those in order (its path's, decoded), and an
  // address however it's written, which starts with a digit (`ADDRESS`; an IPv6 one, a `[`).
  const addressed = urlPages.filter(({ h }) => /^[\d.]+$|^\[/.test(hostOf(decodedUrl(h.url))));
  const ipHost = addressed.length > 0;
  const addressPaths = addressed.map(({ h }) => {
    let path = "";
    try {
      path = new URL(decodedUrl(h.url)).pathname;
    } catch {
      // read by its letters alone
    }
    return { path: skeleton(decodeURIComponentSafe(path)), v6: hostOf(decodedUrl(h.url)).startsWith("[") };
  });
  // And a page whose host a parser writes in punycode (`wiki.xn--bcher-kva.example`), which text
  // writes as itself (`bücher`): its path's letters in order, and a character that isn't ASCII,
  // which a view makes a SUB, where its host may be (review, round 13).
  const idnPaths = urlPages.filter(({ h }) => /(?:^|\.)xn--/.test(hostOf(decodedUrl(h.url)))).map(({ h }) => {
    try {
      return skeleton(decodeURIComponentSafe(new URL(decodedUrl(h.url)).pathname));
    } catch {
      return "";
    }
  });
  // Ids, tiny ids and Notion ids, each looked up by what a run holds, not sought in it one by one:
  // a run costs the same however many pages are hidden (review, round 13: with 1,000 hidden, a run
  // per id took 69× prose). Not a page with no id in its URL, sought one by one by its letters, as
  // `named` seeks it in each view. Each is in a run of its characters, at most as long as the longest. (A
  // Confluence id is read only as digits, `idSpans`.)
  const numericIds = new Set([...confluence].filter((id) => /^\d+$/.test(id)));
  const longest = (xs: Iterable<string>) => {
    let n = 0;
    for (const x of xs) n = Math.max(n, x.length);
    return n;
  };
  const idLength = longest(numericIds);
  const tinyLength = longest(tinyWritten);
  const holdsAny = (s: string, chars: RegExp, set: ReadonlySet<string>, length: number, exactly = false): boolean => {
    if (!set.size) return false;
    for (const m of s.matchAll(chars)) {
      const t = m[0];
      for (let i = 0; i < t.length; i++) {
        for (let j = exactly ? i + length : i + 1; j <= Math.min(t.length, i + length); j++) if (set.has(t.slice(i, j))) return true;
      }
    }
    return false;
  };
  const could = (run: string, runCased: string, runStops: string): boolean => {
    const bare = run.replace(/[*_~`]+/g, "");
    if (holdsAny(bare, /\d+/g, numericIds, idLength)) return true;
    // As written too: an id may be all `_`s (page 248's), and leave no key.
    if (holdsAny(runCased, /[A-Za-z0-9_-]+/g, tinyWritten, tinyLength) || holdsAny(runCased.replace(/_/g, ""), /[A-Za-z0-9-]+/g, tiny, tinyLength)) return true;
    if (holdsAny(bare.replace(/-/g, ""), /[0-9a-f]+/g, notion, 32, true)) return true;
    if (display && bare.includes("display")) return true;
    if (!byUrl.length) return false;
    const flat = skeleton(run);
    return (
      byUrl.some((key) => subsequence(key, flat)) ||
      // (An address in the run with each full stop that isn't ASCII no dot too: mapped, a `。` before it
      // is a dot, which no address follows, review, rounds 18 and 21.)
      addressPaths.some(({ path, v6 }) => subsequence(path, flat) && (v6 ? run.includes("[") : ADDRESS.test(run) || ADDRESS.test(runStops))) ||
      (run.includes(SUB) && idnPaths.some((path) => subsequence(path, flat)))
    );
  };
  // Whether a candidate URL names one, each reading `urlReadings` gives read as `named` reads a
  // view, yes or no. Each candidate once, in every view (most views of a text are the same text).
  const displayOnce = display && new RegExp(display.source, "iu");
  const resolvedVerdicts = new Map<string, boolean>();
  // What reading candidate URLs costs (`resolvedNames`), in characters: each one looked at its
  // length and 16 (its verdict is found by the whole URL), and parsed, 64 more, or 128 where it
  // holds a character that isn't ASCII (a host the parser maps takes it about twice as long), and 64
  // more again where it holds `:443`, parsed against an `http:` base too (`urlReadings`). Past
  // `65536 + 2 * length`, each run that could name one goes whole, so the sweep stays linear in
  // the text however many candidates its runs hold, alike or not.
  let budget = 65536 + 2 * text.length;
  const verdict = (written: string): boolean | undefined => {
    if ((budget -= written.length + 16) < 0) return undefined;
    let got = resolvedVerdicts.get(written);
    if (got === undefined) {
      if ((budget -= (/[^\x00-\x7f]/.test(written) ? 128 : 64) + (HTTPS_PORT.test(written) ? 64 : 0)) < 0) return undefined;
      resolvedVerdicts.set(written, (got = urlReadings(written).some(readingNames)));
    }
    return got;
  };
  // And each run's spans, by what it holds: a run repeated is read once.
  const sweep: Sweep = { could, verdict, spent: () => budget < 0, runs: new Map(), addresses: ipHost, idn: idnPaths.length > 0, display: !!display };
  const readingNames = (reading: string): boolean => {
    // (Composed, as a title is: decoded, `e%CC%81` is `e` then a mark, review, round 23.)
    const cased = reading.normalize("NFC");
    const view = cased.toLowerCase();
    if (!idSpans(view, cased, confluence, tiny, notion)[Symbol.iterator]().next().done) return true;
    const bare = view.replace(/[*_~`]+/g, "");
    if (bare !== view && !idSpans(bare, "", confluence, new Set(), notion)[Symbol.iterator]().next().done) return true;
    if (displayOnce?.test(bare)) return true;
    if (!byUrl.length) return false;
    const flat = skeleton(view);
    return byUrl.some((key) => flat.includes(key));
  };
  const find = function* (view: string, cased: string, opaque: readonly number[], wide: (k: number) => string | undefined): Iterable<[number, number]> {
    yield* named(view, cased);
    yield* resolvedNames(view, cased, opaque, wide, sweep);
  };
  const lines = linesWhere(out, find);
  for (const l of taken) lines.add(l);
  // A link or definition whose destination's lines go takes its text's before them (code
  // review, rounds 3 and 4: wrapped onto the lines before its `](`, it stayed). Merged
  // first, so a paragraph of many reads its lines once.
  // From where its text starts to where it ends (self-review: a destination on the line
  // after its `](`, which only the sweep read, left the `[Signing](` line).
  const extents: [number, number][] = [];
  for (const [first, line, last, end] of reaches) {
    for (let l = line; l <= last; l++) {
      if (!lines.has(l)) continue;
      extents.push([first(), end()]);
      break;
    }
  }
  markMerged(extents, lines);
  // Its labels as written: `withLabels` reads them as CommonMark does (code review, round 12:
  // collapsed here, a no-break space was a space, and the label CommonMark keeps wasn't found).
  return replaceLines(out, withLinked(out, lines, new Set(defined.labels), out === read ? links : undefined), placeholder);
}

/**
 * A Confluence page's tiny link id (`/wiki/x/<id>`, what "Copy link" gives): the page id
 * as little-endian bytes (four at least), base64 with `-` and `_`, padding and trailing
 * `A`s dropped. Checked against 25 live `_links.tinyui` values.
 */
export function tinyId(pageId: string): string {
  let n = BigInt(pageId);
  const bytes: number[] = [];
  for (; n > 0n; n >>= 8n) bytes.push(Number(n & 0xffn));
  while (bytes.length < 4) bytes.push(0);
  return Buffer.from(bytes).toString("base64").replace(/\//g, "-").replace(/\+/g, "_").replace(/=+$/, "").replace(/A+$/, "");
}

/**
 * A tiny link's id as the sweep compares it: its padding `A`s gone, and each `_`, one of its letters
 * and a mark as well (`/x/__aQ` may show `/x/aQ`). A visible page's id that differs from a hidden
 * one's only there is taken for it: of ids this long, about one in a billion.
 */
function tinyKey(id: string): string {
  const letters = id.replace(/_/g, "");
  return letters.slice(0, letters.length - tailOf(letters, "A").length);
}

/** The page id a tiny link's id stands for (`tinyId` read back), padded with `A`s or not; undefined if none. */
export function tinyPage(tiny: string): string | undefined {
  const b64 = tiny.slice(0, tiny.length - tailOf(tiny, "A").length).replace(/-/g, "/").replace(/_/g, "+");
  if (!b64 || b64.length > 11) return undefined; // a page id is 8 bytes at most: 11 letters
  const bytes = Buffer.from(b64.padEnd(Math.ceil(b64.length / 4) * 4, "A"), "base64");
  let n = 0n;
  for (let i = bytes.length - 1; i >= 0; i--) n = (n << 8n) | BigInt(bytes[i]!);
  return n > 0n ? String(n) : undefined;
}

/**
 * What a URL parser makes of a character in a host, as ASCII: letters, digits, `.`, `-` or `_`
 * (UTS #46: `ａ` is `a`, `ﬀ` is `ff`, `。` is `.`, `＿` is `_`), nothing at all for one it ignores (a
 * soft hyphen), or undefined for one it reads as no ASCII. The parser itself is asked, once per
 * code point (about 0.4 µs each, more for one it refuses: about 2 s over every code point, once a
 * process): NFKC is no stand-in, since it misses the dots and the ignored ones and maps some the
 * parser refuses.
 */
const hostAscii = (() => {
  const asked = new Uint8Array(0x110000 >> 3);
  const ascii = new Map<number, string>();
  return (c: string): string | undefined => {
    const cp = c.codePointAt(0)!;
    if (!(asked[cp >> 3]! & (1 << (cp & 7)))) {
      asked[cp >> 3] = asked[cp >> 3]! | (1 << (cp & 7));
      try {
        const host = new URL(`http://x${c}x/`).hostname;
        if (/^x[a-z0-9._-]*x$/.test(host) && !host.startsWith("xn--")) ascii.set(cp, host.slice(1, -1));
      } catch {
        // no character a host holds
      }
    }
    return ascii.get(cp);
  };
})();

/**
 * Whether a character is part of a URL to a reader, inside a SUB: a letter, digit or mark (`ü`, `é`,
 * `デ`, which a parser writes in punycode), or one a parser maps to ASCII in a host (`ａ`, `。`, a soft
 * hyphen). Punctuation, spaces and symbols end one (`「`, a no-break space, `’`), though a parser takes
 * some in a host (`「`, in punycode): a reader doesn't (review, round 22: read as what a parser maps,
 * `ü` ended a URL, and no start fell on it after a no-break space). And ASCII by `ENDS`, as the view
 * ends a URL, a SUB holding some where a reference stands for nothing (`&zzz;`) (review, round 24:
 * each a URL's, the `;` before `ｉntranet/…` hid its start).
 */
const inUrl = (c: string): boolean => (c <= "\x7f" ? !ENDS.includes(c) : hostAscii(c) !== undefined || /[\p{L}\p{N}\p{M}]/u.test(c));

/** `s` percent-decoded, or as it is where it isn't valid. */
function decodeURIComponentSafe(s: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

/** Whether `key`'s characters are in `s` in order. */
function subsequence(key: string, s: string): boolean {
  let i = 0;
  for (let k = 0; k < s.length && i < key.length; k++) if (s[k] === key[i]) i++;
  return i === key.length;
}

// What a URL parser resolves, so that a URL read as written may name another page: a dot segment
// (`%2e` a dot: decoded), an empty segment a server merges, a default port (`ftp:`'s 21 too), a
// port with a zero before it (`:08080` is `:8080`), a `;` (a servlet container takes a segment's
// parameters off: `/pages;x/900` is `/pages/900`).
const RESOLVES = /\/\.|[^:/]\/\/|:0*(?:443|80|21)(?![0-9])|:0\d|;/;
// What ends a URL in text, as a reader takes one: a link's `)`, an attribute's quote, a sentence's
// `,`, a table's `|`, markup, a tag's `<`, a query's `&` (a URL that's one of its values), and a
// character that isn't ASCII (SUB in a view: a no-break space, `」`, `、`). Each is a candidate end,
// so a closer the URL holds (`Foo_(bar)`, `Bob''s`) is one too.
const ENDS = ")]}\"'`>,;:!*_~|<&\u001a";
// And what opens a URL in text, a bracket one may be written in, after which one may start, though
// it ends none (`a/b(intranet/…)`, read from the run's start only, lost `intranet` to a `..`:
// review, round 15).
const OPENS = "([{";
// Of those, what markup reads: taken out of a name, a character after it may join it (`900_1`).
const MARKS = "*_~`";
// A special scheme, which a URL parser reads a host after with no slashes (`https:host/…`).
const SCHEME = /^(?:https?|wss?|ftp):/;
// What a parser drops of a host's port: the zeros before its digits (`:08080`), and a default one
// (`:443`, `ftp:`'s `:21`), its zeros too. (Each read apart: one pattern took `:0443` whole, never
// `:443`, review, round 23.)
const PORT_ZEROS = /(?<=:)0+(?=\d)/;
const PORT_DROPPED = /:0*(?:443|80|21)$/;
// A host written without its scheme, then its path: a name with a dot in it, and a dot after it
// that a parser keeps (`acme.atlassian.net.`), and a port, which may be empty
// (`acme.atlassian.net:443/`, `acme.atlassian.net:/`: review, round 16); a `%` a character decoded
// from percent-encoding, as a parser decodes a host (`acme.atl%61ssian.net`); a SUB, a character that
// isn't ASCII (`wiki.bücher.example`). The grammar `hostTests` reads, which is tested against it: a
// run's tokens aren't.
export const BARE_HOST = /^[a-z0-9%_\u001a-]+(?:\.[a-z0-9%_\u001a-]+)+\.?(?::\d*)?\/$/;
// An address however it's written, a digit first (`10.0.0.1`, `0xa.0.0.1`, `167772161`), where a
// host is: after `//` or a special scheme, or before a `/` or a `:` written without one; and the same
// written without a scheme as a host, then its path (no dot needed), an IPv6 one in brackets too.
const ADDRESS = /(?:\/\/|(?:https?|wss?|ftp):)\d|(?<![a-z0-9.])\d[0-9a-fx.]*[:/]/;
export const ADDRESS_HOST = /^(?:\d[0-9a-fx.]*|\[[0-9a-f:.]+\])(?::\d*)?\/$/;

/**
 * Whether `t.slice(s, e)` is a host written without a scheme, then its `/` (`BARE_HOST`, or with
 * `addresses` `ADDRESS_HOST` too), for any `s` and `e`, each in constant time once `t` is read
 * backwards. Each token tested whole read a host again from each start in it: after a SUB, a start
 * is a SUB or `_` (a `’` before each `_a`, letters joined to a mark: `a\u034fa\u034f…`), each in a
 * host, so a run of them took 70 to 190 times what prose did (review, round 14).
 */
export function hostTests(t: string, addresses: boolean): (s: number, e: number) => boolean {
  const n = t.length;
  // From each offset, the first at or after it that `of` doesn't take (`n` where none).
  const firstNot = (of: RegExp) => {
    const to = new Int32Array(n + 1);
    to[n] = n;
    for (let i = n - 1; i >= 0; i--) to[i] = of.test(t[i]!) ? to[i + 1]! : i;
    return to;
  };
  // A host's labels and their dots; a port's digits.
  const label = firstNot(/[a-z0-9%_\u001a.-]/);
  const digits = firstNot(/\d/);
  // The first `.` from each offset, and the first of two together.
  const dot = new Int32Array(n + 1);
  const dots = new Int32Array(n + 1);
  dot[n] = dots[n] = n;
  for (let i = n - 1; i >= 0; i--) {
    dot[i] = t[i] === "." ? i : dot[i + 1]!;
    dots[i] = t[i] === "." && t[i + 1] === "." ? i : dots[i + 1]!;
  }
  // An address's: a digit and what follows it, or in brackets.
  const hex = addresses ? firstNot(/[0-9a-fx.]/) : undefined;
  const v6 = addresses ? firstNot(/[0-9a-f:.]/) : undefined;
  return (s, e) => {
    // (An empty token ends in no `/`, or its tail is before its start.)
    if (t[e - 1] !== "/") return false;
    // After the host: its `/`, or a port (its digits, or none) and then it.
    const tail = (j: number) => j === e - 1 || (t[j] === ":" && digits[j + 1] === e - 1);
    // Labels to where the host ends, each one at least a character, and two at least (a dot between
    // two, not the one a host may end in).
    const h = label[s]!;
    const last = t[h - 1] === "." ? h - 1 : h;
    if (t[s] !== "." && dot[s]! < last && dots[s]! >= h - 1 && tail(h)) return true;
    if (!hex || !v6) return false;
    if (/\d/.test(t[s]!) && tail(hex[s + 1]!)) return true;
    const b = v6[s + 1]!;
    return t[s] === "[" && b > s + 1 && t[b] === "]" && tail(b + 1);
  };
}
// Where a host may be: before a `/`, or a `:` and a port or a path (after `//` or a scheme, or
// written without one).
const HOSTED = /\/|:[\d/]/;
const RELATIVE_BASE = "https://relative.invalid/";
// And `http:`'s, where a candidate holds `https:`'s default port, which that base drops.
const PLAIN_BASE = "http://relative.invalid/";
const HTTPS_PORT = /:0*443(?![0-9])/;
// What a view makes of a run of characters that aren't ASCII (`View.wide` says which).
const SUB = "\u001a";

/**
 * What `resolvedNames` reads by: whether a run could name a hidden page, each candidate's verdict
 * (none past the budget), each run's spans (relative to its start) by the view and text it holds, and
 * whether a hidden page's host is an address, or one a parser writes in punycode, or a page is read by
 * its space and title (so a run with a host, or a character that isn't ASCII, is read though it holds
 * no dot segment).
 */
type Sweep = { could: (run: string, runCased: string, runStops: string) => boolean; verdict: (written: string) => boolean | undefined; spent: () => boolean; runs: Map<string, [number, number][]>; addresses: boolean; idn: boolean; display: boolean };

/**
 * Where a view names a hidden page once a URL in it is resolved, read structurally: in each run of
 * text (to whitespace) that holds something a URL parser resolves and could name one (`could`),
 * each candidate URL, from a place one may start to a place one may end, is parsed by the
 * platform's URL parser as a browser does (each character decoded from percent-encoding, `opaque`,
 * encoded again), and its path read as a server does too (`urlReadings`). Each candidate that
 * `verdict` says names one yields its span.
 *
 * A SUB is parsed as what it stands for (`wide`), so a parser maps a host's characters itself (`ａcme`
 * is `acme`), and it still ends a URL where a reader ends one.
 *
 * Starts: the run's, and just after each `?`, `#`, each of what ends a URL (`ENDS`) and each bracket
 * that may open one (`OPENS`), where another may start; inside a SUB, at each character of a URL after
 * one that ends one (`inUrl`: `「ａcme…`, `\u00a0übersicht…`), and at the first where one may start
 * (`|ｉntranet/…`), and after each full stop that isn't ASCII (`。１６７…`);
 * each `//`, each special scheme (`SCHEME`), and each host written without one
 * (`BARE_HOST`, or `ADDRESS_HOST` where a hidden page's host is an address), after a character no
 * host holds, read as a parser maps it. A later `/` needs none: each reading resolves a
 * candidate's path past its first `/` (`urlReadings`), so a path from a later `/` is part of one
 * from an earlier start. Ends: the run's, each of what ends a URL in text (`ENDS`), each dot in the
 * punctuation before one (a sentence's: `/...|`), and each place another starts, and punctuation that's
 * no letter, digit, dot, slash, `%` or `-` just before one (`…/900(//x/../..`, `…/overview/..=//x/../..`: one URL may end
 * where the next starts; and after a SUB, so a SUB's letters are read whole, `hAM\u034f\u00a0/../y`),
 * and inside a SUB, before each character that ends a URL after one of a URL (a host's last characters
 * before what ends one: `//192.168.100.２００」`, `//wiki.café\u00a0`). Each start is read to each end, but an
 * end another stands for:
 * An end at a closer that isn't markup (or a sentence's dot, a start or the punctuation before one, or
 * inside a SUB), in no start's host or first segment, with no `/.`
 * after it and no dot segment just before it, reads as the run's end does with more after it,
 * which every name read here survives (an id ends at a non-digit, a URL's letters only grow; and a
 * SUB's first character, a letter or digit a mark joins, is as much the name's as a reader's, who
 * takes it: `…/900` then `1\u034f` names 9001).
 * Markup's ends are each read: taken out of a name, it joins the characters either side. So is
 * each end in a host, where more after it may change what host a parser reads (`//3232261320` is
 * `192.168.100.200`, `//3232261320)` none).
 * A run that holds what another held yields what that one did. Past what `verdict` spends in all
 * (it says none), the run goes whole.
 */
function* resolvedNames(view: string, cased: string, opaque: readonly number[], wide: (k: number) => string | undefined, sweep: Sweep): Iterable<[number, number]> {
  // And where a hidden page's host is an address, a run that may hold a host (`HOSTED`): a
  // parser writes an address another way (`0xa.0.0.1` and `167772161` are `10.0.0.1`).
  const resolves = (s: string) => RESOLVES.test(s) || (sweep.addresses && HOSTED.test(s));
  if (!resolves(view) && !view.includes(SUB)) return;
  // A run with what each SUB in it stands for mapped as a parser maps it in a host, where a
  // character maps to ASCII (`ａcme` is `acme`, `0xa。0` is `0xa.0`), and where each place in it is
  // in that: what `could` and a host's start read. A run where one maps is read, since a parser
  // maps it.
  // And the same with each full stop that isn't ASCII a SUB, not the dot it maps to (`stops`), where an
  // address is sought: after `。`, `１６７７７２１６１` starts one (review, round 21).
  const mappedRun = (r0: number, r1: number): { text: string; stops: string; at: Int32Array } => {
    const at = new Int32Array(r1 - r0 + 1);
    const parts: string[] = [];
    const stopParts: string[] = [];
    let n = 0;
    for (let k = r0; k < r1; k++) {
      at[k - r0] = n;
      const c = view[k]!;
      const w = c === SUB ? wide(k) : undefined;
      let piece = c;
      let stop = c;
      if (w !== undefined) {
        // What doesn't map, one SUB however many characters, as a view writes them. (Whether it ends
        // in one is kept as it's built: `endsWith` read it whole each time, about 50 ms for a SUB of
        // 64 KB, review, round 16.)
        piece = "";
        stop = "";
        let sub = false;
        for (const ch of w) {
          const to = ch > "\x7f" ? hostAscii(ch) : ch.toLowerCase();
          if (to) {
            piece += to;
            stop += to === "." && ch > "\x7f" ? SUB : to;
            sub = false;
          } else if (to === undefined && !sub) {
            piece += SUB;
            stop += SUB;
            sub = true;
          }
        }
      }
      parts.push(piece);
      stopParts.push(stop);
      n += piece.length;
    }
    at[r1 - r0] = n;
    return { text: parts.join(""), stops: stopParts.join(""), at };
  };
  // A run cased (for a tiny id), each SUB what it stands for, as a server reads a path: a letter a
  // mark joined is that letter (`hAM\u034f` names `hAM`; read with its SUB, `hA`: review, round 15).
  const casedRun = (r0: number, r1: number): string => {
    let s = "";
    for (let k = r0; k < r1; k++) s += view[k] === SUB ? (wide(k) ?? SUB) : cased[k]!;
    return s;
  };
  // The structure as a browser reads it: a character decoded from percent-encoding is part of its
  // segment (`%2F` no `/`, `%22` no quote, `%20` no space, `%3F` no query).
  const read = masked(view, opaque);
  let input: string | undefined;
  let to: Int32Array | undefined;
  for (const run of read.matchAll(/\S+/g)) {
    const r0 = run.index;
    const r1 = r0 + run[0].length;
    const v = view.slice(r0, r1);
    if (!resolves(v) && !v.includes(SUB)) continue;
    if (!input || !to) {
      const parts: string[] = [];
      to = new Int32Array(view.length + 1);
      const was = new Set(opaque);
      let n = 0;
      for (let k = 0; k < view.length; k++) {
        to[k] = n;
        // (A SUB as what it stands for, which a parser reads: in a host, `ａ` is `a`.)
        const c = was.has(k) ? `%${cased.charCodeAt(k).toString(16).toUpperCase().padStart(2, "0")}` : cased[k] === SUB ? (wide(k) ?? SUB) : cased[k]!;
        parts.push(c);
        n += c.length;
      }
      to[view.length] = n;
      input = parts.join("");
    }
    // What the run holds decides what it names: read once, by its view and what it gives the parser.
    // What was decoded follows from those: a view decodes every `%` before two hex digits, so a `%XX`
    // given is one encoded again (`opaque`), and a `%` decoded from `%25` is `%25`. (Its view too: two
    // views may hold a run's characters in SUBs split another way, review, round 13.) Looked up
    // before anything else is read of it, so a run alike costs a lookup.
    // (The view's half by its length first: either may hold a U+0000, review, round 16. And where each
    // SUB starts in what the parser is given: two side by side may split it another way, `ａ|。ｂ` or
    // `ａ。|ｂ`, and the starts inside them differ, review, round 21.)
    let split = "";
    for (let k = r0; k < r1; k++) if (view[k] === SUB) split += `${to[k]! - to[r0]!},`;
    const held = `${v.length}:${v}${split}\u0000${input.slice(to[r0]!, to[r1]!)}`;
    const known = sweep.runs.get(held);
    if (known) {
      for (const [i, j] of known) yield [r0 + i, r0 + j];
      continue;
    }
    // (Stored once it's read, so a run alike never yields what a run half read did.)
    const spans: [number, number][] = [];
    // Read only where a parser resolves something in it, or maps a character in it (or, where a
    // page's host is one a parser writes in punycode, it holds a character that isn't ASCII; or, where
    // a page is read by its space and title, it holds one and `display`, markup out as `named` reads
    // it, which `named` reads in no view: a title's `é` is a SUB there, review, rounds 20 and 21), and
    // it could name a hidden page.
    // Otherwise it names none, and nor does a run alike.
    const mapped = v.includes(SUB) ? mappedRun(r0, r1) : undefined;
    const m = mapped?.text ?? v;
    if (!(resolves(v) || m !== v || ((sweep.idn || (sweep.display && v.replace(/[*_~`]+/g, "").includes("display"))) && m.includes(SUB))) || !sweep.could(m, mapped ? casedRun(r0, r1) : cased.slice(r0, r1), mapped?.stops ?? v)) {
      sweep.runs.set(held, spans);
      continue;
    }
    // Past the budget, the run goes whole: its first candidate (its start to its end) would get no
    // verdict, so none is read.
    if (sweep.spent()) {
      spans.push([0, r1 - r0]);
      sweep.runs.set(held, spans);
      yield [r0, r1];
      continue;
    }
    // Each start: the run's; just after each `?` and `#` (a URL's query or fragment, where another may
    // start: `?next=wiki/…`), each of what ends a URL and each bracket that may open one; each `//`,
    // special scheme and host written without one; and inside a SUB (below).
    const starts: number[] = [];
    // And where in the parser's input each starts: inside a SUB, past what it reads as no host's.
    const from: number[] = [];
    // Where some start's host, or first segment, is: `+1` where one begins, `-1` where it ends.
    const hosts = new Int32Array(r1 - r0 + 1);
    // Where one starts, not inside a SUB: where one before it may end too.
    const starting = new Uint8Array(r1 - r0 + 1);
    // Where the next `/`, `?` or `#` is from each place, read once backwards.
    const next = new Int32Array(r1 - r0 + 1);
    next[r1 - r0] = r1;
    for (let k = r1 - 1; k >= r0; k--) next[k - r0] = "/?#".includes(read[k]!) ? k : next[k + 1 - r0]!;
    // Whether a host written without a scheme starts at `k`, its characters as decoded, as a parser
    // decodes a host (`1%36%37772161`), and mapped as it maps them (`0xa。0。0。1`).
    // (Read backwards once, for the first start that asks: `hostTests`.)
    let isHost: ((s: number, e: number) => boolean) | undefined;
    const hostAt = (k: number): boolean => {
      if (mapped) {
        isHost ??= hostTests(mapped.text, sweep.addresses);
        return isHost(mapped.at[k - r0]!, mapped.at[Math.min(next[k - r0]! + 1, r1) - r0]!);
      }
      // (To the run's end at most, as mapped: past it, a run alike elsewhere would read another
      // character, review, round 17.)
      isHost ??= hostTests(view.slice(r0, r1), sweep.addresses);
      return isHost(k - r0, Math.min(next[k - r0]! + 1, r1) - r0);
    };
    // Its host or first segment from `host` (after its slashes) to its next `/`, `?` or `#`.
    const holds = (host: number) => {
      while (host < r1 && read[host] === "/") host++;
      hosts[host - r0]!++;
      hosts[next[host - r0]! - r0]!--;
    };
    for (let k = r0; k < r1; k++) {
      const c = read[k]!;
      const before = k > r0 ? read[k - 1]! : " ";
      // And just after each of what ends a URL in text, where another may start, and each bracket
      // that may open one (`OPENS`), its first segment what's before it (as the readings by run read
      // each piece cut at a closer). (Never on a `?`, a `#` or a closer itself: all query, fragment
      // or text before a URL.)
      const after = k === r0 || before === "?" || before === "#" || ENDS.includes(before) || OPENS.includes(before);
      const opens = after && c !== "?" && c !== "#" && !ENDS.includes(c);
      let host = -1; // where its host or first segment starts, after its slashes
      if (c === "/" && before !== "/" && read[k + 1] === "/") {
        host = k;
      } else if ("hwf".includes(c) && !/[a-z0-9+.-]/.test(before) && SCHEME.test(read.slice(k, k + 6))) {
        // A special scheme, which a parser reads a host after with no slashes, whatever it holds
        // (`https:acme。atlassian。net/…`, `http:intranet/…`, `http:167772161/…`).
        host = read.indexOf(":", k) + 1;
      } else if (opens || (!/[a-z0-9.%_-]/.test(before) && hostAt(k))) {
        // A host written without its scheme after what's no host's (`','acme.atlassian.net/…`).
        host = k;
      }
      if (host >= 0) {
        starts.push(k);
        from.push(to[k]!);
        starting[k - r0] = 1;
        holds(host);
      }
      // A SUB is both what ends a URL (`「`, a no-break space) and a host's letters (`ａ`, which a
      // parser maps to `a`, or `ü`, which it writes in punycode): one may start inside it, at each
      // character of a URL after one that ends one (`inUrl`), and on it where one may start, at such
      // a character first (review, rounds 16 and 22: `「ａcme.atlassian.net/…`, `|ｉntranet/…`,
      // `x\u00a0übersicht.example/…` had no start before their host).
      if (c !== SUB) continue;
      let maps = !after || host >= 0;
      let j = 0;
      for (const ch of wide(k) ?? "") {
        const was = maps;
        const ascii = ch <= "\x7f" ? ch : hostAscii(ch);
        maps = inUrl(ch);
        if (maps && !was) {
          starts.push(k);
          from.push(to[k]! + j);
          holds(k);
        }
        // (And after a full stop that isn't ASCII, which ends what's before it, though a parser maps
        // it to a dot: `x。１６７７７２１６１/…`, review, round 21.)
        if (ascii === "." && ch > "\x7f") maps = false;
        j += ch.length;
      }
    }
    // The last `/.` in the run (as decoded: a server reads `%2F..`), and each end another can't stand for.
    const lastDot = v.lastIndexOf("/.") + r0;
    // Whether only punctuation that may follow a URL is between each place and what ends one (or
    // the run's end): a sentence's dots before a closer (`/...|A|`).
    const closing = new Uint8Array(r1 - r0 + 1);
    closing[r1 - r0] = 1;
    for (let k = r1 - 1; k > r0; k--) closing[k - r0] = ENDS.includes(read[k]!) || ((read[k] === "." || read[k] === "?") && closing[k + 1 - r0]!) ? 1 : 0;
    // Where another starts, or only punctuation that's no letter, digit, dot, slash, `%` or `-` is
    // between a place and where one does (`..(`, `..=`): a URL before it may end there, its last
    // segment its own (`/..`). (A path may hold such punctuation: an end there only adds a candidate.)
    const ahead = new Uint8Array(r1 - r0 + 1);
    for (let k = r1 - 1; k > r0; k--) ahead[k - r0] = starting[k - r0] || (!/[a-z0-9./\\%-]/.test(read[k]!) && ahead[k + 1 - r0]) ? 1 : 0;
    // Where each ends: in the view (its span's end), and in the parser's input.
    const ends: number[] = [];
    const till: number[] = [];
    let seg = r0; // where the segment holding `k` starts, after its `/`
    let inHost = 0; // how many starts' hosts or first segments hold `k`
    for (let k = r0; k < r1; k++) {
      inHost += hosts[k - r0]!;
      if (k > r0 && view[k - 1] === "/") seg = k;
      const c = read[k]!;
      // Each of what ends a URL in text, each of a sentence's dots before one, and each place another
      // starts, or punctuation before it, where a reader may end the one before it
      // (`…/900(//example.com/../../..)`, `…/overview/..=//x/../..`: read on to where the run ends
      // only, the later `..` climbed back into it, review, round 17).
      const end = k > r0 && (ENDS.includes(c) || (c === "." && closing[k - r0]) || ahead[k - r0]);
      // The segment before it a dot segment (`.` or `..`).
      const dots = k - seg <= 2 && view.slice(seg, k).replace(/\./g, "") === "" && k > seg;
      const kept = inHost > 0 || dots || lastDot >= k - 1;
      if (end && (kept || MARKS.includes(c))) {
        ends.push(k);
        till.push(to[k]!);
      }
      // And inside a SUB, before each character that ends a URL after one of a URL (`inUrl`): a host's
      // last characters, then what ends one (`//192.168.100.２００」`, its `２００` mapped to `200`, and
      // `//wiki.café\u00a0`: review, rounds 18 and 22). Its span ends after the SUB.
      if (c !== SUB || !kept) continue;
      let maps = false;
      let j = 0;
      for (const ch of wide(k) ?? "") {
        const was = maps;
        maps = inUrl(ch);
        if (was && !maps) {
          ends.push(k + 1);
          till.push(to[k]! + j);
        }
        j += ch.length;
      }
    }
    ends.push(r1);
    till.push(to[r1]!);
    // (In the parser's input, so a start or end inside a SUB is read where it is.)
    read: for (let e = 0; e < ends.length; e++) {
      for (let i = 0; i < starts.length; i++) {
        if (from[i]! >= till[e]!) break;
        const got = sweep.verdict(input.slice(from[i]!, till[e]!));
        if (got === undefined) {
          spans.length = 0;
          spans.push([0, r1 - r0]);
          break read;
        }
        if (got) spans.push([starts[i]! - r0, ends[e]! - r0]);
      }
    }
    // Merged, so the run yields (and a run alike yields again) no more spans than it's long.
    merge(spans);
    sweep.runs.set(held, spans);
    for (const [i, j] of spans) yield [r0 + i, r0 + j];
  }
}

/**
 * A candidate URL as a browser resolves it (relative, against a host that names no page), then as a
 * server reads its path: decoded, normalized, `//` merged (and a servlet container, its `;`
 * parameters off). Each from its host on, decoded; a relative one's path alone (a host it doesn't
 * name holds no letters of a page's URL).
 *
 * Its host kept as written too, in front of its path resolved, its port as given and with a default
 * one dropped: one no
 * parser reads (`https://bad%zzhost/…`). And one that doesn't start with `/` with its first segment
 * kept whole, as the readings by run read a run's (text before the URL, or a host), a `..` climbing
 * out of none of it: written without its scheme (`acme.atlassian.net/../x/../wiki/…`, its host a
 * host), and as written. (No row needs the last, nor a scheme's start or its parse with no base: a
 * start follows each of what ends a URL, a `:` among them, as in `Docs:wiki/…` and `http:intranet/…`.
 * They're kept.)
 */
function urlReadings(written: string): string[] {
  const readings: string[] = [];
  const read = (u: URL, host: string, before = "") => {
    const search = percentDecoded(u.search);
    const served = servedPath(u.pathname);
    // Its host as given, and with a port another scheme's default dropped (`:80` against an
    // `https:` base): a page's own port may be one (`http://intranet.corp:21/`, review, round 19:
    // only dropped, `//intranet.corp:21/…` named no page).
    const given = `${before}${host}`;
    for (const lead of new Set([given, given.replace(PORT_ZEROS, ""), given.replace(PORT_DROPPED, "")])) {
      readings.push(`${lead}${percentDecoded(u.pathname)}${search}`, `${lead}${posix.normalize(served)}${search}`);
      // And as a servlet container reads it, each segment's `;` parameters taken off (`..;` is `..`).
      if (served.includes(";")) readings.push(`${lead}${posix.normalize(served.replace(/;[^/]*/g, ""))}${search}`);
    }
  };
  const relative = resolvedUrl(written);
  if (relative) read(relative, relative.href.startsWith(RELATIVE_BASE) && !/^[/\\]{2}/.test(written) ? "" : `//${relative.host}`);
  // And against an `http:` base where it holds `:443`, which an `https:` one drops: a page's own port
  // on `http:`, its host written as a parser rewrites it (`//167772161:443/…`, review, round 24: the
  // host as written kept the port, but not the parser's host).
  const plain = HTTPS_PORT.test(written) ? resolvedUrl(written, PLAIN_BASE) : undefined;
  if (plain) read(plain, plain.href.startsWith(PLAIN_BASE) && !/^[/\\]{2}/.test(written) ? "" : `//${plain.host}`);
  // With a scheme, as written too: against an `https:` base, `https:host/…` is a path.
  if (/^[a-z][a-z0-9+.-]*:/i.test(written)) {
    try {
      const u = new URL(written);
      read(u, `//${u.host}`);
    } catch {
      // not a URL on its own
    }
  }
  // A host as written too, in front of its path resolved (its port as given, and with a default one
  // dropped, by `read`): one no parser
  // reads (`https://bad%zzhost/…`).
  const authority = /^(?:[a-z][a-z0-9+.-]*:)?\/\/+([^/?#]*)(.*)$/is.exec(written);
  if (authority) {
    const rest = pathUrl(authority[2]!);
    if (rest) read(rest, "", `//${percentDecoded(authority[1]!)}`);
  } else if (!written.startsWith("/")) {
    // (What looks like a scheme may be a host and its port: `acme.atlassian.net:443/…`.)
    const hosted = resolvedUrl(`//${written}`);
    if (hosted) read(hosted, `//${hosted.host}`);
    const plainHosted = HTTPS_PORT.test(written) ? resolvedUrl(`//${written}`, PLAIN_BASE) : undefined;
    if (plainHosted) read(plainHosted, `//${plainHosted.host}`);
    const slash = written.indexOf("/");
    const first = written.slice(0, slash);
    if (slash > 0 && written[slash + 1] !== "/" && !/[?#]/.test(first)) {
      const rest = pathUrl(written.slice(slash));
      if (rest) read(rest, "", percentDecoded(first));
    }
  }
  return readings;
}

/** `spans` (each `[from, to)`) sorted and with those that overlap or touch joined, in place. */
function merge(spans: [number, number][]): void {
  spans.sort((x, y) => x[0] - y[0]);
  let n = 0;
  for (const s of spans) {
    const last = spans[n - 1];
    if (last && s[0] <= last[1]) last[1] = Math.max(last[1], s[1]);
    else spans[n++] = s;
  }
  spans.length = n;
}

/** What follows a host or a first segment, resolved as the path it is (`//wiki` an empty segment, not a host). */
function pathUrl(rest: string): URL | undefined {
  try {
    return new URL(`${RELATIVE_BASE.slice(0, -1)}${rest.startsWith("/") ? "" : "/"}${rest}`);
  } catch {
    return undefined;
  }
}

/** `view` with each of `opaque` a `%`: a character in a segment, as a browser reads it. */
function masked(view: string, opaque: readonly number[]): string {
  if (!opaque.length) return view;
  const c = view.split("");
  for (const k of opaque) c[k] = "%";
  return c.join("");
}

/** Where a view (decoded; lower case, and `cased` as written) names one of these pages: by id, or a tiny link. */
function* idSpans(view: string, cased: string, confluence: Set<string>, tiny: Set<string>, notion: Set<string>): Iterable<[number, number]> {
  // The editor's link too, and an id with leading zeros.
  if (confluence.size) for (const m of view.matchAll(/(?:\/pages\/(?:edit(?:-v\d+)?\/)?|pageid=)0*(\d+)(?!\d)/g)) if (confluence.has(m[1]!)) yield [m.index, m.index + m[0].length];
  // Padded with `A`s, a tiny id is the same: they're zero bytes past the id's (`tinyKey`).
  if (tiny.size) for (const m of cased.matchAll(/\/[xX]\/([A-Za-z0-9_-]+)/g)) if (tiny.has(tinyKey(m[1]!))) yield [m.index, m.index + m[0].length];
  if (notion.size)
    for (const m of view.matchAll(/(?<![0-9a-f])[0-9a-f]{8}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{12}(?![0-9a-f])/g))
      if (notion.has(m[0].replace(/-/g, ""))) yield [m.index, m.index + m[0].length];
}

export function redactMirror(page: MirrorPage, hidden: readonly MirrorPage[], placeholder: string): string {
  return redactHiddenLinks(page.markdown, hidden, placeholder, page.links_to);
}
