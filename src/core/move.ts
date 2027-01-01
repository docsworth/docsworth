import { posix } from "node:path";
import { type Identity, visiblePages } from "./acl.js";
import { assetsDir } from "./attachments.js";
import { applyEdits, type Edit } from "./edits.js";
import { EXTERNAL, linkPath, linkSpans, pageLinks, readDestination } from "./links.js";
import { extractLinks, type Page, type Repo, resolveLink } from "./repo.js";

// Moving a page, or a folder of them (move-folder.ts): its file, its attachments, and the links that
// name them, so every link still names the same file afterwards. A link is rewritten where CommonMark reads it (`linkSpans`, as
// adopt rewrites links), and the result is checked by parsing it whole: if any link would name
// another file, or lose its query or fragment, nothing is rewritten and the move is refused. Only
// the body: frontmatter bytes never pass through here. Links written as raw HTML, as docs-site
// routes or as full URLs aren't rewritten; after the move, one under the knowledge root names no
// page, and redaction reads it as `[restricted page]` for every reader.

export const MOVE_TO_MAX = 200;
/** One segment of `move_to`: at most 100 characters, starting with a letter or digit (so never `..`). */
export const SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;

export const MOVE_TO_SHAPE =
  "`move_to` must be a path under the knowledge root, ending .md, at most 200 characters, each segment at most 100 letters, digits, `.`, `-` and `_`, starting with a letter or digit and not ending .assets";

/** `move_to` read as a path under the knowledge root: the repo path it names, or why not. */
export function checkDestination(knowledgeRoot: string, moveTo: unknown, from: string): { path: string } | { refused: string } {
  if (typeof moveTo !== "string" || !moveTo || moveTo.length > MOVE_TO_MAX) return { refused: MOVE_TO_SHAPE };
  const segments = moveTo.split("/");
  const last = segments.at(-1)!;
  if (!segments.every((s) => SEGMENT.test(s) && !s.endsWith(".assets")) || !last.endsWith(".md") || last === ".md") return { refused: MOVE_TO_SHAPE };
  const path = posix.join(knowledgeRoot.replace(/\/+$/, ""), moveTo);
  if (path === from) return { refused: "`move_to` is the page's own path" };
  return { path };
}

/**
 * Where each file goes: the page, each of its attachments (repo paths under its `.assets/`), and
 * each upload, by the path a link to it would have had beside the page where it was (so a link
 * the editor wrote before the move follows it).
 */
export function planMoves(from: string, to: string, assets: readonly string[], uploads: readonly string[] = []): Map<string, string> {
  const moves = new Map<string, string>([[from, to]]);
  const [oldDir, newDir] = [assetsDir(from), assetsDir(to)];
  for (const a of assets) if (a.startsWith(`${oldDir}/`)) moves.set(a, newDir + a.slice(oldDir.length));
  for (const name of uploads) moves.set(`${oldDir}/${name}`, `${newDir}/${name}`);
  return moves;
}

/** A destination's query and fragment, from its first `?` or `#`. */
const suffixOf = (dest: string) => {
  const i = dest.search(/[?#]/);
  return i < 0 ? "" : dest.slice(i);
};
/** The same, as written: a backslash escaping that `?` or `#` kept with it. */
const rawSuffixOf = (raw: string) => {
  const i = raw.search(/\\?[?#]/);
  return i < 0 ? "" : raw.slice(i);
};

/**
 * A path segment as a destination writes it, read back by `resolveLink`'s `decodeURI`: `encodeURI`,
 * plus the parentheses a destination can't hold bare. Null for a name `decodeURI` can't give back
 * (`#` and `?` stay encoded as `%23` and `%3F`).
 */
export function writeSegment(segment: string): string | null {
  if (segment === "..") return segment;
  if (/[#?]/.test(segment)) return null;
  // `&` escaped, so `a&amp;b` isn't read as the entity it spells (CommonMark decodes them in a destination).
  return encodeURI(segment).replace(/\(/g, "%28").replace(/\)/g, "%29").replace(/&/g, "\\&");
}

/**
 * Whether `path` reads as one file both ways: Docsworth resolves with `decodeURI` (lint, the
 * loader, redaction), which keeps `%23`, `%3F`, `%2F` and the rest of the reserved characters
 * encoded, while a browser decodes each segment whole. Where they differ, which file the link
 * names depends on who reads it, so it isn't rewritten: the move is refused instead.
 */
function oneReading(path: string): boolean {
  return browserDecoded(path) === (() => {
    try {
      return decodeURI(path);
    } catch {
      return null;
    }
  })();
}

/** A path as a browser decodes it: each segment whole; null where one can't be. */
function browserDecoded(path: string): string | null {
  try {
    return path.split("/").map(decodeURIComponent).join("/");
  } catch {
    return null;
  }
}

/** A path segment a browser reads as `.` or `..`, encoded or not (`%2e` is a dot to WHATWG URL). */
const DOT_SEGMENT = /^(?:\.|%2e){1,2}$/i;

/** Whether a link's path names a directory: it ends with `/`, or with a `.` or `..` segment. */
const endsAsDirectory = (path: string) => path.endsWith("/") || DOT_SEGMENT.test(path.slice(path.lastIndexOf("/") + 1));

/**
 * `resolveLink`, but reading the path as a browser and then a server do: the other reading of an
 * ambiguous link. Dot segments are resolved first, with what percent-encoding stands for kept in
 * its segment (`a%2Fb/..` climbs out of `a%2Fb` only); then each segment is decoded, and what
 * that leaves is resolved again, as a server reads it.
 */
export function browserTarget(from: string, path: string): string | null {
  const raw = path
    .split("/")
    .map((s) => (DOT_SEGMENT.test(s) ? s.replace(/%2e/gi, ".") : s))
    .join("/");
  const resolved = raw.startsWith("/") ? posix.normalize(raw.slice(1)) : posix.normalize(posix.join(posix.dirname(from), raw));
  const decoded = browserDecoded(resolved);
  return decoded === null ? null : posix.normalize(decoded);
}

/** A path as `moves` keys one: a link to a directory may end with `/`, and names the same one without. */
const bare = (path: string) => path.replace(/\/+$/, "");

/** Where a link in a text that moves from `from` to `to` names, as its file and its query and fragment, the moves applied. */
function readingOf(dest: string, from: string, moves: ReadonlyMap<string, string>): string {
  const path = dest && !EXTERNAL.test(dest) ? linkPath(dest) : "";
  if (!path) return `as written: ${dest}`;
  const target = bare(resolveLink(from, path));
  // A directory (`x/`, `x/.`) and the file `x` are two URLs to a browser.
  return `${moves.get(target) ?? target}${endsAsDirectory(path) ? "/" : ""}${suffixOf(dest)}`;
}

export type Rewrite = { body: string; rewritten: number } | { refused: { dest: string; target: string | null } };

/**
 * `body` (a text at `from`, which moves to `to`; the same path for a page that only links to the
 * moved one) with each link written to name the file it named before, `moves` applied. Refused,
 * with the first link it can't, if any link would name another file afterwards, read whole.
 */
export function rewriteLinks(body: string, from: string, to: string, moves: ReadonlyMap<string, string>): Rewrite {
  const sameDir = posix.dirname(from) === posix.dirname(to);
  const edits: Edit[] = [];
  for (const span of linkSpans(body)) {
    const path = span.dest && !EXTERNAL.test(span.dest) ? linkPath(span.dest) : "";
    if (!path) continue;
    const target = bare(resolveLink(from, path));
    const refuse = { refused: { dest: span.dest, target: target === ".." || target.startsWith("../") ? null : target } };
    const moved = moves.get(target);
    const rootRelative = path.startsWith("/");
    const stays = rootRelative || sameDir;
    // A link Docsworth and a browser read as two files: left only where neither file moves and
    // the text doesn't either; else which one it should follow depends on who reads it.
    if (!oneReading(path)) {
      const other = browserTarget(from, path);
      if (moved || other === null || moves.has(bare(other)) || !stays) return refuse;
      continue;
    }
    // Unchanged: a root-relative link to a file that stays, and a relative one from a text whose
    // directory stays, to a file that stays.
    if (!moved && stays) continue;
    // A relative link out of the repo names something this can't map: its meaning would change.
    if (refuse.refused.target === null) return refuse;
    const goal = moved ?? target;
    // Right already from where the text goes (two files of one folder moved together): left as written.
    if (bare(resolveLink(to, path)) === goal) continue;
    const near = posix.relative(posix.dirname(to), goal) || ".";
    // `.` and `..` are directories to a browser, so a link with no slash names the text's own directory,
    // or one above it, from the one over that: `../ops`.
    const rel = rootRelative ? `/${goal}` : endsAsDirectory(near) && !endsAsDirectory(path) ? posix.join(near, "..", posix.basename(goal)) : near;
    const segments = rel.split("/").map((s, i) => (rootRelative && i === 0 ? "" : writeSegment(s)));
    if (segments.some((s) => s === null)) return refuse;
    let written = segments.join("/") + (endsAsDirectory(path) && !rel.endsWith("/") ? "/" : "");
    if (!rootRelative && EXTERNAL.test(written)) written = `./${written}`; // a first segment that would read as a scheme
    const raw = written + rawSuffixOf(span.raw);
    const dest = readDestination(raw, span.angle);
    // CommonMark must read it back as naming the file, with the query and fragment it had.
    // As a file: a trailing slash is the whole-parse check's to compare (`readingOf`).
    if (EXTERNAL.test(dest) || bare(resolveLink(to, linkPath(dest))) !== bare(goal) || suffixOf(dest) !== suffixOf(span.dest)) return refuse;
    if (raw !== span.raw) edits.push({ start: span.start, end: span.end, insert: raw });
  }
  const out = edits.length ? applyEdits(body, edits) : body;
  // Read whole: every link names what it named, from where the text now is.
  const before = pageLinks(body).map((d) => readingOf(d, from, moves));
  const after = pageLinks(out).map((d) => readingOf(d, to, new Map()));
  const i = before.findIndex((b, k) => b !== after[k]);
  if (i >= 0 || before.length !== after.length) {
    // The first link that reads otherwise, or, where only the count differs, the first past the shorter list.
    const k = i >= 0 ? i : Math.min(before.length, after.length);
    const dest = pageLinks(body)[k] ?? pageLinks(out)[k] ?? "";
    const path = dest && !EXTERNAL.test(dest) ? linkPath(dest) : "";
    const target = path ? resolveLink(from, path) : null;
    return { refused: { dest, target: target && !target.startsWith("..") ? target : null } };
  }
  return { body: out, rewritten: edits.length };
}

/**
 * The pages `who` can see, other than those that move, whose links (as CommonMark or the loader
 * reads them, by Docsworth's reading or a browser's) name a file that moves. Only those: a page
 * they can't see is never read here, so it can't change what a move says or does. A link only a
 * browser reads as a moved file (`a%23b.md` for `a#b.md`) brings its page in too, so that
 * `rewriteLinks` refuses it rather than the move leaving it broken.
 */
export function linkingPages(repo: Repo, who: Identity, moves: ReadonlyMap<string, string>): Page[] {
  // By path: a page that moves may come from another load of the repo than this one.
  return visiblePages(repo, who).filter((p) => !moves.has(p.path) && linksTo(p.body, p.path, moves));
}

/** Whether a page's body, at `from`, links (as CommonMark or the loader reads it, either reading) to a file that moves. */
export function linksTo(body: string, from: string, moves: ReadonlyMap<string, string>): boolean {
  const dests = [...extractLinks(body), ...pageLinks(body).filter((d) => d && !EXTERNAL.test(d)).map(linkPath)];
  return dests.some((d) => {
    if (!d) return false;
    if (moves.has(bare(resolveLink(from, d)))) return true;
    const other = browserTarget(from, d);
    return other !== null && moves.has(bare(other));
  });
}
