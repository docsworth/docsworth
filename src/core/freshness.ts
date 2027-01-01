import { createHash } from "node:crypto";
import { closeSync, existsSync, openSync, readFileSync, readSync, realpathSync, statSync } from "node:fs";
import { basename, join, posix, relative, resolve, sep } from "node:path";
import { CONFIG_PATH, loadConfig } from "./config.js";
import { addDuration, daysBetween, type Duration, type DurationUnit, formatDate, parseDate, parseDuration, subtractDuration, utcToday } from "./duration.js";
import { UserError } from "./errors.js";
import { frontmatterSpan, splitFrontmatter } from "./frontmatter.js";
import { GIT, gitAtLeast as atLeast, GIT_OUTPUT_MAX, gitAt, gitBytesAt, type GitRunner, type GitVersion, honoursNoLazyFetch, isPartialClone, parseGitVersion } from "./git.js";
import { checkoutOf, noHistory } from "./history.js";
import { knowledgeRootCheck } from "./init.js";
import type { Node } from "commonmark";
import { Parser } from "./commonmark.js";
import { linkSpans, pageLinks } from "./links.js";
import { printable } from "./printable.js";
import { computeSla } from "./sla.js";
import { readRecords, recordCounts, type RecordedPage } from "./verifications.js";

// `docsworth freshness`: how long since each page of a docs folder changed, from git alone.
// No init, no config, no frontmatter: it runs on any repository's docs, so a reader can check
// a number about their own docs in a minute. Read-only: it runs git with lazy fetching off,
// and reads page files only inside the repository.
//
// A page's date is when its text last changed on the checked-out branch: the first-parent
// chain, each commit against its first parent, so a merge lands as one change. A pure move
// between markdown files keeps the page's date, and so does a change to its frontmatter alone:
// adopting a folder, or verifying it, says nothing of how old its pages are.

export class FreshnessError extends UserError {}

export interface FreshnessOptions {
  now: Date;
  /** A page unchanged for longer than this is counted (Docsworth's period grammar); default 365d. */
  olderThan?: string;
  /** The most old trees read to check files pages name; past it, pages are counted as not checked. Default 100. */
  maxTrees?: number;
  /** The most page bytes read in one request to git. Default 64 MB. */
  chunkBytes?: number;
  /** The most blames, lookups of files added since a line, and trees they read, one run makes; past it, pages are checked only at their newest change. Default 500. */
  maxBlames?: number;
}

export interface FolderRow {
  /** A folder below `dir` with a trailing slash (everything under it), or a folder's own pages: `docs/ (top level)`. */
  folder: string;
  pages: number;
  unchanged: number;
  oldest: string;
  newest: string;
}

export interface FreshnessReport {
  as_of: string;
  /** The folder reported on, relative to the repository's top (`.` for the top itself). */
  dir: string;
  older_than: string;
  /** A page last changed before this day is unchanged. */
  cutoff: string;
  pages: number;
  unchanged: number;
  folders: FolderRow[];
  /** Every page, relative to `dir`, oldest first. */
  files: { path: string; changed: string }[];
  review_dates: {
    docsworth?: { pages: number; past_due: number };
    tech_docs?: { pages: number; past_due: number; unread: number };
  };
  /** Commits that are the last change to many of the pages counted as changed. */
  bulk: { commit: string; date: string; pages: number; subject: string }[];
  /** Files in the repository that pages name, which existed since the line naming them was written (or when the page last changed), and are gone now. */
  gone: GoneReport;
}

export interface GoneReport {
  /** Pages that name a file in the repository, as it is now, or was when the page last changed or since a line naming it was written. */
  naming: number;
  /** Pages not checked: over PAGE_READ_MAX, or past the cap on old trees. */
  unchecked: number;
  /**
   * Pages with a reference checked only at the page's newest change: git couldn't blame the page
   * (a name that isn't UTF-8, a partial clone lacking old blobs, a lone CR), the line naming it
   * wasn't found for sure, or the run's line reads (`maxBlames`: blames, lookups and the trees
   * they read) ran out.
   */
  undated: number;
  /**
   * Each page naming a file that's gone, by path under `dir`, its files by removal; null where git
   * couldn't be asked. `plan`: a plan or spec (by its folder or file name), whose files were
   * often meant to go.
   */
  pages: { path: string; plan: boolean; files: { path: string; removed: string | null; commit: string | null }[] }[];
}

export interface Freshness {
  report: FreshnessReport;
  /** The repository's top, by real path. */
  repo: string;
  /** The repository's own files under `dir` (a README, say), which aren't counted as pages, by path under it: said beside the count. */
  aside: string[];
  /** The cap on old trees this run read, for the line that says what wasn't checked. */
  treeCap: number;
  /** The cap on line reads (blames and later-added lookups), for the line that says what was checked only at a page's newest change. */
  blameCap: number;
}

/** A page of docs, by its file's name. */
export const PAGE = /\.(md|mdx|markdown|md\.erb)$/i;
/** A repository's own files, not docs pages, in any folder (the hand count's rule). */
const REPO_FILES = new Set(["README", "CHANGELOG", "LICENSE", "CONTRIBUTING", "CODE_OF_CONDUCT", "SECURITY", "AGENTS", "CLAUDE"]);
/**
 * Every markdown file in the repository, so a move into `dir` from elsewhere is seen. One loose pattern, whose
 * names PAGE then picks from: git tries each pattern on every name in each folder a commit touched.
 */
const PATHSPEC = ":(icase)*.m[da]*";
/** On every git call: a missing object is an error, never a fetch (git 2.44.1, 2.45.1, 2.46+). */
const NO_FETCH = { GIT_NO_LAZY_FETCH: "1" };
/** Frontmatter is at most 16 KB (FRONTMATTER_MAX), and the delimiters fit in the rest. */
const FRONTMATTER_READ = 20 * 1024;
/** A bulk commit is the last change to at least this many pages, and this share of them all. */
const BULK_PAGES = 10;
const BULK_SHARE = 0.2;
const BULK_SHOWN = 3;
export const FOLDERS_SHOWN = 15;
/** A page over this many bytes isn't read for the files it names. */
export const PAGE_READ_MAX = 1 << 20;
const CHUNK_BYTES = 64 << 20;
const MAX_TREES = 100;
const MAX_BLAMES = 500;
const COMMIT = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
/** The most trees of commits that added a reading one line reads. */
const ADDER_TREES = 25;
/** Line trees kept for reuse, the most recently used: pages dated by one bulk commit share it. */
const LINE_TREES_KEPT = 32;
/** The most (block, literal) pairs one page's spans are located by. */
const SPAN_SCANS = 200;
export const GONE_SHOWN = 10;

// Names cross from git as bytes: one character per byte (latin1) is exact whatever the
// encoding, so two names that differ only in invalid UTF-8 stay two names. The rules below
// test only ASCII (`/`, extensions, file names, a leading dot), which latin1 keeps as it is.
const asBytes = (b: Buffer) => b.toString("latin1");
/** A name as text to print: UTF-8, any invalid byte as U+FFFD. */
export const asText = (name: string) => Buffer.from(name, "latin1").toString("utf8");

// Which git can be kept from fetching: shared with history.ts, from git.ts.
export { type GitVersion, honoursNoLazyFetch, isPartialClone, parseGitVersion } from "./git.js";
const versionText = (v: GitVersion) => `${v.major}.${v.minor}.${v.patch}`;

/** What a file below `dir` is: a page; a repository file like a README, left out of the count (`aside`); or null, where it isn't markdown or is under a dot folder. */
function kindOf(rel: string): "page" | "aside" | null {
  const segs = rel.split("/");
  const name = segs.at(-1)!;
  if (!PAGE.test(name) || segs.slice(0, -1).some((s) => s.startsWith("."))) return null;
  return REPO_FILES.has(name.replace(PAGE, "").toUpperCase()) ? "aside" : "page";
}

interface Entry {
  status: string;
  before: string;
  after: string;
  path: string;
}
interface Commit {
  sha: string;
  date: string;
  entries: Entry[];
}

/** `git log -z --raw --format=dw:%H %cs` as commits. Anything else in it is a broken assumption, so it throws. */
function parseLog(out: string): Commit[] {
  const commits: Commit[] = [];
  let entry: Omit<Entry, "path"> | null = null;
  for (const raw of out.split("\0")) {
    // The token after an entry is its path, as it is: a name can start with a line break.
    if (entry) {
      if (PAGE.test(raw)) commits.at(-1)!.entries.push({ ...entry, path: raw });
      entry = null;
      continue;
    }
    const token = raw.replace(/^\n/, "");
    const header = /^dw:([0-9a-f]+) (\d{4}-\d{2}-\d{2})$/.exec(token);
    const change = /^:\d{6} \d{6} ([0-9a-f]+) ([0-9a-f]+) ([A-Z])\d*$/.exec(token);
    if (header) commits.push({ sha: header[1]!, date: header[2]!, entries: [] });
    else if (change && commits.length) entry = { before: change[1]!, after: change[2]!, status: change[3]! };
    else if (token) throw new Error(printable(`freshness: unexpected output from git log: ${JSON.stringify(asText(token).slice(0, 80))}`));
  }
  return commits;
}

/** A commit that changed a page, and the page's blobs before it (all zeros where it wasn't there) and after. */
interface Change {
  date: string;
  sha: string;
  before: string;
  after: string;
}

/**
 * Each page's changes, walking from HEAD back to the root. A page tracks a name, its path to
 * start with:
 * - an entry that changes the name's content counts;
 * - an `A` is the page's creation, and tracking stops, unless exactly one `D` and one `A` in
 *   the commit share its blob: a pure move, which dates nothing and moves tracking to the old
 *   name. Any other identical blob is ambiguous, and read as a creation;
 * - a `D`, and a mode change (the same blob both sides), date nothing.
 */
function changesOf(pages: string[], commits: Commit[]): { changes: Change[]; latest: string; name: string }[] {
  // `latest` is the first commit in the walk that changed the page's content: its newest change,
  // whatever the dates say. `name` is what the page was called there.
  const changed = pages.map(() => ({ changes: [] as Change[], latest: "", name: "" }));
  const tracked = new Map(pages.map((p, i) => [p, i]));
  for (const c of commits) {
    if (tracked.size === 0) break;
    const deleted = new Map<string, string[]>();
    const added = new Map<string, number>();
    for (const e of c.entries) {
      if (e.status === "D") deleted.set(e.before, [...(deleted.get(e.before) ?? []), e.path]);
      else if (e.status === "A") added.set(e.after, (added.get(e.after) ?? 0) + 1);
    }
    for (const e of c.entries) {
      const i = tracked.get(e.path);
      if (i === undefined || e.status === "D" || e.before === e.after) continue;
      if (e.status === "A") {
        tracked.delete(e.path);
        const from = deleted.get(e.after);
        if (from?.length === 1 && added.get(e.after) === 1 && !tracked.has(from[0]!)) {
          tracked.set(from[0]!, i);
          continue;
        }
      }
      const p = changed[i]!;
      if (!p.latest) Object.assign(p, { latest: c.sha, name: e.path });
      p.changes.push({ date: c.date, sha: c.sha, before: e.before, after: e.after });
    }
  }
  // On one first-parent line, the `A` or change that put each path there is in the walk.
  const missing = changed.findIndex((p) => !p.changes.length);
  // Not a UserError, so the CLI doesn't escape it: escaped here, since a page's name could hold anything.
  if (missing >= 0) throw new Error(printable(`freshness: no commit dated ${asText(pages[missing]!)}, which can't happen on a first-parent line: please report it`));
  return changed;
}

/** What's kept of a page's version to compare it by: many are read at once, so not its text. */
interface Version {
  /** Its text after the frontmatter, blank lines before it aside, as a hash. */
  text: string;
  /** What's before that, 16 KB at most. */
  top: Buffer;
}

function versionOf(bytes: Buffer): Version {
  const all = asBytes(bytes);
  const start = frontmatterSpan(all)?.bodyStart ?? 0;
  const text = all.slice(start).replace(/^(?:[ \t]*\r?\n)+/, "");
  return { text: createHash("sha256").update(text, "latin1").digest("hex"), top: Buffer.from(bytes.subarray(0, start)) };
}

/** Whether two versions of a page differ in their frontmatter alone. False where one can't be read, or what's between its rules isn't fields. */
const sameText = (a: Version | undefined, b: Version | undefined): boolean =>
  a !== undefined && b !== undefined && a.text === b.text && [a, b].every(({ top }) => !top.length || splitFrontmatter(top.toString("utf8"), { quiet: true }).data !== null);

/**
 * The change that dates each page: the newest of its text. By committer date, since on one line
 * dates can still run backwards (a rebase, an import). A version git doesn't have (a partial clone)
 * or over PAGE_READ_MAX can't be compared, and counts as a change of the text.
 */
function* datePages(pages: { changes: Change[] }[], chunkBytes: number, failed: Failed): GitSteps<Change[]> {
  const queues = pages.map((p) => [...p.changes].sort((a, b) => (a.date === b.date ? 0 : a.date < b.date ? 1 : -1)));
  // Where every newer change left the text as it was, the last dates it.
  const dated = queues.map((q) => q.at(-1)!);
  let left = queues.flatMap((q, i) => (q.length > 1 ? [i] : []));
  // One change of each page, then two, four, …: most are dated by their newest, and one whose
  // frontmatter a bot has written a hundred times takes seven reads.
  for (let at = 0, look = 1; left.length; at += look, look *= 2) {
    const next = (i: number) => queues[i]!.slice(at, at + look);
    const versions = new Set(left.flatMap(next).filter((c) => !/^0+$/.test(c.before)).flatMap((c) => [c.before, c.after]));
    const texts = yield* blobTexts([...versions], chunkBytes, failed, versionOf);
    left = left.filter((i) => {
      const c = next(i).find((c) => !sameText(texts.get(c.before), texts.get(c.after)));
      if (c) dated[i] = c;
      return !c && queues[i]!.length > at + look;
    });
  }
  return dated;
}

interface Dated {
  segs: string[];
  date: string;
  unchanged: boolean;
}

/**
 * Rows by folder below `dir`: each first-level folder, except that one holding more than half
 * of all pages, with subfolders, is shown by its subfolders instead, and so on down. A split
 * folder's own pages are a `(top level)` row.
 */
function folderRows(pages: Dated[]): FolderRow[] {
  type Row = { prefix: string[]; subtree: boolean; pages: Dated[] };
  const rowsOf = (prefix: string[], under: Dated[]): Row[] => {
    const rows = new Map<string, Row>();
    for (const p of under) {
      const subtree = p.segs.length > prefix.length + 1;
      const key = subtree ? `/${p.segs[prefix.length]}` : "";
      const row = rows.get(key) ?? { prefix: subtree ? [...prefix, p.segs[prefix.length]!] : prefix, subtree, pages: [] };
      row.pages.push(p);
      rows.set(key, row);
    }
    return [...rows.values()];
  };
  let rows = rowsOf([], pages);
  for (;;) {
    const big = rows.find((r) => r.subtree && 2 * r.pages.length > pages.length && r.pages.some((p) => p.segs.length > r.prefix.length + 1));
    if (!big) break;
    rows = [...rows.filter((r) => r !== big), ...rowsOf(big.prefix, big.pages)];
  }
  const label = (r: Row) => {
    const folder = r.prefix.map(asText).join("/");
    return r.subtree ? `${folder}/` : folder ? `${folder}/ (top level)` : "(top level)";
  };
  return rows
    .map((r) => {
      const dates = r.pages.map((p) => p.date).sort();
      return { folder: label(r), pages: r.pages.length, unchanged: r.pages.filter((p) => p.unchanged).length, oldest: dates[0]!, newest: dates.at(-1)! };
    })
    .sort((a, b) => b.unchanged - a.unchanged || b.pages - a.pages || (a.folder < b.folder ? -1 : a.folder > b.folder ? 1 : 0));
}

/**
 * Each page's review date as Docsworth's readers take it: the newer of its `last_verified` and a
 * verification record that counts (verifications.ts), read from the clone when the repo's config
 * names its GitHub repository; undefined where the frontmatter's stands.
 */
function reviewDates(top: string, fms: (Record<string, unknown> | null)[], now: Date): (string | undefined)[] {
  let githubRepo: string | undefined;
  try {
    githubRepo = loadConfig(top).github.repo;
  } catch {
    return [];
  }
  const ids = fms.map((fm) => (typeof fm?.id === "string" ? fm.id : "")).filter(Boolean);
  const read = readRecords(top, githubRepo, ids);
  if (!read?.records.size) return [];
  const today = formatDate(utcToday(now));
  return fms.map((fm) => {
    if (!fm || typeof fm.id !== "string" || typeof fm.last_verified !== "string") return undefined;
    const record = read.records.get(fm.id);
    const page = { id: fm.id, status: fm.status as RecordedPage["status"], owner_team: String(fm.owner_team), last_verified: fm.last_verified };
    return record && recordCounts(page, record, today) && record.verified >= fm.last_verified ? record.verified : undefined;
  });
}

/** A page's frontmatter from the working tree, read only when no link is on its path. */
function frontmatterOf(top: Buffer, path: string): Record<string, unknown> | null {
  const abs = Buffer.concat([top, Buffer.from(sep), Buffer.from(sep === "/" ? path : path.replaceAll("/", sep), "latin1")]);
  let real: Buffer;
  try {
    real = realpathSync(abs, { encoding: "buffer" });
  } catch {
    return null; // deleted in the working tree: its git date still counts
  }
  // A link anywhere on the way, the page or a folder above it, could lead out of the repository.
  if (!real.equals(abs) || !statSync(real).isFile()) return null;
  const fd = openSync(real, "r");
  try {
    const buf = Buffer.alloc(FRONTMATTER_READ);
    const n = readSync(fd, buf, 0, buf.length, 0);
    return splitFrontmatter(buf.subarray(0, n).toString("utf8")).data;
  } finally {
    closeSync(fd);
  }
}

const UNITS: Record<string, DurationUnit> = { day: "d", week: "w", month: "m", year: "y" };

/** When a tech-docs page is due: `last_reviewed_on` + `review_in` (`6 months`), or null when either doesn't read. */
export function techDocsDue(lastReviewedOn: unknown, reviewIn: unknown): Date | null {
  const date = parseDate(lastReviewedOn);
  const m = typeof reviewIn === "string" ? /^\s*(\d{1,4})\s*(day|week|month|year)s?\s*$/i.exec(reviewIn) : null;
  if (!date || !m) return null;
  return addDuration(date, { n: Number(m[1]), unit: UNITS[m[2]!.toLowerCase()]! } satisfies Duration);
}

// Files a page names that are gone: a page names a file in the repository (a link, a path in an
// inline code span, or one in a command there or in a code block) that existed when the page last changed and
// exists nowhere now. That's an observation, not a guess: the page points at something that isn't there.
//
// Nothing goes back to git as a path but the removal lookup: arguments become UTF-8, which would
// change a latin1 name's bytes, a path is pathspec syntax, and a name can hold a line break. So
// pages are read by blob id and trees listed whole.

/** A path in an inline code span: two segments or more, the last with an extension, and an optional line number. */
const SPAN_PATH = /^(?:\.\/)?((?:[\p{L}\p{N}_.@-]+\/)+[\p{L}\p{N}_@-][\p{L}\p{N}_.@-]*\.[\p{L}\p{N}]+)(?::\d+(?:-\d+)?)?$/u;
/** For `candidatesIn`'s `all`: two segments or more whatever the last one's name, or a name alone with an extension. */
const ANY_PATH = /^(?:\.\/)?((?:[\p{L}\p{N}_.@-]+\/)+[\p{L}\p{N}_@-][\p{L}\p{N}_.@-]*|[\p{L}\p{N}_@-][\p{L}\p{N}_.@-]*\.[\p{L}\p{N}]+)(?::\d+(?:-\d+)?)?$/u;
/** What stands between the words of a command or a config: a shell's own characters, and a list's. */
const WORD_ENDS = /[\s"'`=(){}<>|;,&]+/;
/** A URL from its `://`, its query too: `https://ci.example.org/run?file=src/a.py` names no file here. */
const URL_REST = /:\/\/[^\s"'`<>]+/g;
/** What ends a word that ends a sentence, as in a script's comment: `# as in scripts/deploy.sh.` Tried once a run, not at each of its dots. */
const WORD_STOP = /(?<![.:])[.:]+$/;
/** A destination with a scheme: a URL, not a file in the repository. */
const SCHEME = /^[a-z][a-z0-9+.-]*:/i;

export interface Candidate {
  /** A word is one of a code block's, or of a code span that isn't itself a path, and read as a span is. */
  kind: "link" | "span" | "word";
  /** A span read only as written, from the page's folder or the top: never by a unique ending. */
  exact?: true;
  /**
   * A span's path, in latin1 (its UTF-8 bytes) so it compares with tree names; a link's path as
   * CommonMark reads it, still percent-encoded (ASCII), resolved by `linkPath`.
   */
  text: string;
  /** A link's whole destination, as CommonMark reads it: what `linkSpans` locates. */
  dest?: string;
  /** A span's whole literal, or a word's (`:12` and all), as UTF-8 text. */
  literal?: string;
  /** A span's block, and its words': its first and last line in the body (the nearest node with a source position). A code block's word: its own line. */
  block?: [number, number];
}

export interface TreeIndex {
  /** Every entry that isn't a folder: files, links, submodules. */
  files: Set<string>;
  /** Every folder, without its slash. */
  dirs: Set<string>;
  /** Files by base name, for a code span's unique ending. */
  byBase: Map<string, string[]>;
}

export function indexTree(names: Iterable<string>): TreeIndex {
  const idx: TreeIndex = { files: new Set(), dirs: new Set(), byBase: new Map() };
  for (const name of names) {
    idx.files.add(name);
    const base = posix.basename(name);
    const bucket = idx.byBase.get(base);
    if (bucket) bucket.push(name);
    else idx.byBase.set(base, [name]);
    for (let i = name.indexOf("/"); i >= 0; i = name.indexOf("/", i + 1)) idx.dirs.add(name.slice(0, i));
  }
  return idx;
}

export const latin1 = (text: string) => Buffer.from(text, "utf8").toString("latin1");

/** A URL path segment as a server reads it: decoded, in latin1; as written where it doesn't decode. */
function decodeSegment(seg: string): string {
  try {
    return latin1(decodeURIComponent(seg));
  } catch {
    return seg;
  }
}

/**
 * The file a link from `page` names, or null above the top: resolved as a browser resolves it, with
 * what percent-encoding stands for kept in its segment (`%2e` is a dot, `%2F` isn't a slash); then
 * read as a server does, each segment decoded and the path resolved again.
 */
function linkPath(page: string, raw: string): string | null {
  const absolute = raw.startsWith("/");
  const segs = absolute ? [] : posix.dirname(page).split("/").filter((s) => s && s !== ".").map((s) => ({ s, encoded: false }));
  // An empty segment is one, as a browser keeps it: `src//../a.py` is src/a.py, its `..` taking the empty one.
  for (const s of (absolute ? raw.slice(1) : raw).split("/")) {
    const dots = s.replace(/%2e/gi, ".");
    if (dots === ".") continue;
    if (dots === "..") {
      if (!segs.length) return null;
      segs.pop();
      continue;
    }
    segs.push({ s, encoded: true });
  }
  const served = posix.normalize(segs.map((x) => (x.encoded ? decodeSegment(x.s) : x.s)).join("/"));
  return served === "." || served === ".." || served.startsWith("../") ? null : served.replace(/\/+$/, "");
}

/**
 * What a page's body names: link and image destinations, paths that are an inline code span, and paths among
 * the words of its other code spans and its code blocks. With `all` (`affected`, which asks only about files that
 * are there or just were), those a file that's gone can't be told by too: a name alone (`deploy.sh`), or one with
 * no extension.
 */
export function candidatesIn(body: string, all = false): Candidate[] {
  const out: Candidate[] = [];
  for (const dest of pageLinks(body)) {
    if (!dest || dest.startsWith("#") || dest.startsWith("//") || SCHEME.test(dest)) continue;
    const cut = dest.replace(/[?#][\s\S]*$/, "");
    const last = cut.replace(/\/+$/, "").split("/").at(-1)!;
    if (!cut || PAGE.test(decodeSegment(last))) continue;
    out.push({ kind: "link", text: cut, dest });
  }
  const walker = new Parser().parse(body).walker();
  for (let e = walker.next(); e; e = walker.next()) {
    // `code` is an inline code span; fenced and indented code are `code_block`.
    const block = e.node.type === "code_block";
    if (!e.entering || !(block || e.node.type === "code")) continue;
    const literal = e.node.literal ?? "";
    let n: Node | null = e.node;
    while (n && !n.sourcepos) n = n.parent;
    const within: Candidate["block"] = n ? [n.sourcepos[0][0], n.sourcepos[1][0]] : undefined;
    // A span that is a path is read whole, and any other as the words of a command: `scripts/deploy.sh payments-api`.
    const m = block || all ? null : SPAN_PATH.exec(literal);
    if (m) {
      if (!PAGE.test(m[1]!)) out.push({ kind: "span", text: latin1(m[1]!), literal, block: within });
      continue;
    }
    // A block's text is its source's lines, one for one: a fenced one's from the line after its fence.
    const first = block ? e.node.sourcepos[0][0] + (e.node.info === null ? 0 : 1) : 0;
    literal.split("\n").forEach((line, i) => {
      for (const word of line.replace(URL_REST, " ").split(WORD_ENDS)) {
        const path = (all ? ANY_PATH : SPAN_PATH).exec(word.replace(WORD_STOP, ""))?.[1];
        if (!path || PAGE.test(path)) continue;
        out.push({ kind: "word", text: latin1(path), ...(SPAN_PATH.test(path) ? {} : { exact: true }), literal: word, block: block ? [first + i, first + i] : within });
      }
    });
  }
  return out;
}

/**
 * The body lines (from 1) that name each candidate, where that's certain; null where it isn't.
 * A link: where `linkSpans` (which commonmark.js confirms) finds its destination written, a
 * reference link's definition included. A span, or a word of one: commonmark.js gives inline nodes no position,
 * but its literal has no whitespace, so it stands in the source as it is, on one line
 * of its block (as does every code span's with that literal): the line, when every occurrence of
 * the literal in the block's text is on one line. Otherwise (the path on two lines, a nested
 * span, a multi-line one beside it) none: another line's age says nothing about the reference's.
 */
function namingLines(body: string, cands: Candidate[]): Map<Candidate, number[] | null> {
  const out = new Map<Candidate, number[] | null>();
  const starts = [0];
  for (let i = body.indexOf("\n"); i >= 0; i = body.indexOf("\n", i + 1)) starts.push(i + 1);
  const lineOf = (offset: number) => {
    let lo = 0;
    let hi = starts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (starts[mid]! <= offset) lo = mid;
      else hi = mid - 1;
    }
    return lo + 1;
  };
  // Each located destination's lines, once: a page of many links is read once, not once a link.
  const located = new Map<string, number[]>();
  for (const l of cands.some((c) => c.kind === "link") ? linkSpans(body) : []) {
    const at = located.get(l.dest) ?? [];
    const line = lineOf(l.start);
    if (!at.includes(line)) at.push(line);
    located.set(l.dest, at);
  }
  const lines = body.split("\n");
  const inBlock = new Map<string, number[] | null>();
  for (const c of cands) {
    if (c.kind === "link") {
      out.set(c, located.get(c.dest!) ?? null);
      continue;
    }
    if (!c.block) {
      out.set(c, null);
      continue;
    }
    const key = `${c.block[0]}:${c.block[1]} ${c.literal}`;
    let at = inBlock.get(key);
    if (at === undefined) {
      // Each (block, literal) scanned once, and at most SPAN_SCANS of them a page: a table of
      // thousands of paths would otherwise be scanned once a path.
      if (inBlock.size >= SPAN_SCANS) at = null;
      else {
        const hits = new Set<number>();
        for (let i = c.block[0]; i <= c.block[1]; i++) if ((lines[i - 1] ?? "").includes(c.literal!)) hits.add(i);
        at = hits.size === 1 ? [...hits] : null;
      }
      inBlock.set(key, at);
    }
    out.set(c, at);
  }
  return out;
}

export type Resolved = { kind: "file" | "dir"; path: string } | { kind: "ambiguous" } | null;

/** A normalized path, or null where it climbs above the top or is the top itself. */
const inside = (p: string) => (p === ".." || p.startsWith("../") || p === "." ? null : p.replace(/\/+$/, ""));

/**
 * Where a candidate points in a tree, read from a page named `page`: a link exactly, a span with a unique ending too. A file that `hides` says its
 * reader isn't told of is as one that isn't there, so it can neither be what a path means nor make it mean two.
 */
export function resolveIn(c: Candidate, page: string, t: TreeIndex, hides: (path: string) => boolean = () => false): Resolved {
  const there = (p: string) => t.files.has(p) && !hides(p);
  if (c.kind === "link") {
    const p = linkPath(page, c.text);
    if (p && there(p)) return { kind: "file", path: p };
    if (p && t.dirs.has(p)) return { kind: "dir", path: p };
    return null;
  }
  const fromPage = inside(posix.normalize(posix.join(posix.dirname(page), c.text)));
  if (fromPage && there(fromPage)) return { kind: "file", path: fromPage };
  // A name alone is a file beside the page, or none: every page's `package.json` isn't the one at the top.
  const top = c.text.includes("/") ? inside(posix.normalize(c.text)) : null;
  if (!top) return null;
  if (there(top)) return { kind: "file", path: top };
  if (c.exact) return null;
  const ending = (t.byBase.get(posix.basename(top)) ?? []).filter((f) => f.endsWith(`/${top}`) && !hides(f));
  if (ending.length === 1) return { kind: "file", path: ending[0]! };
  return ending.length > 1 ? { kind: "ambiguous" } : null;
}

/** `ls-tree -r -z` entries: each one's id and name. */
function parseTree(out: string): { oid: string; name: string }[] {
  return out
    .split("\0")
    .filter(Boolean)
    .map((entry) => {
      const m = /^\d{6} \w+ ([0-9a-f]+)\t([\s\S]*)$/.exec(entry);
      if (!m) throw new Error(printable(`freshness: unexpected output from git ls-tree: ${JSON.stringify(asText(entry).slice(0, 80))}`));
      return { oid: m[1]!, name: m[2]! };
    });
}

interface GonePage {
  /** The page's path from the repository's top, latin1. */
  path: string;
  /** Its newest content commit, and its name there. */
  latest: string;
  name: string;
}

/** A read of git the gone-file rule asks for, always with GIT_NO_LAZY_FETCH. `magic`: pathspecs with their own magic, not read literally. */
interface GitAsk {
  args: string[];
  input?: Buffer;
  magic?: boolean;
}

interface GitGot {
  status: number | null;
  stdout: Buffer;
  stderr: Buffer;
  error?: Error;
}

/**
 * Steps that read git, yielding each read: `freshness` runs them synchronously, and `goneFiles`
 * (a page's rail in `docsworth serve`) without holding the event loop. One rule for both.
 */
type GitSteps<T> = Generator<GitAsk, T, GitGot>;

type Failed = (what: string, r: { error?: Error; stderr: Buffer }) => Error;

function runSync<T>(repo: string, steps: GitSteps<T>): T {
  let next = steps.next();
  while (!next.done) next = steps.next(gitBytesAt(repo, next.value.args, NO_FETCH, next.value.input));
  return next.value;
}

async function runAsync<T>(git: GitRunner, top: string, steps: GitSteps<T>): Promise<T> {
  let next = steps.next();
  while (!next.done) {
    const r = await git.run(top, next.value.args, { input: next.value.input, magic: next.value.magic });
    next = steps.next({ status: r.status, stdout: r.stdout, stderr: Buffer.from(r.stderr) });
  }
  return next.value;
}

/** A commit's whole tree, its names indexed. */
function* treeOf(sha: string, what: string, failed: Failed): GitSteps<TreeIndex> {
  const out = yield { args: ["ls-tree", "-r", "-z", sha] };
  if (out.status !== 0) throw failed(what, out);
  return indexTree(parseTree(asBytes(out.stdout)).map((e) => e.name));
}

/**
 * What `keep` keeps of each page's text, by blob id, read in requests of at most `chunkBytes` each: of
 * those over PAGE_READ_MAX, or that a partial clone doesn't have, nothing.
 */
function* blobTexts<T>(oids: string[], chunkBytes: number, failed: Failed, keep: (bytes: Buffer) => T): GitSteps<Map<string, T>> {
  const texts = new Map<string, T>();
  const check = yield { args: ["cat-file", "--batch-check"], input: Buffer.from([...new Set(oids)].map((oid) => `${oid}\n`).join("")) };
  if (check.status !== 0) throw failed("the pages' sizes", check);
  const sizeOf = new Map<string, number>();
  for (const line of check.stdout.toString("latin1").split("\n")) {
    const m = /^([0-9a-f]+) blob (\d+)$/.exec(line); // or `<oid> missing`
    if (m && Number(m[2]) <= PAGE_READ_MAX) sizeOf.set(m[1]!, Number(m[2]));
  }
  const readable = oids.filter((oid) => sizeOf.has(oid));
  for (let i = 0; i < readable.length; ) {
    const chunk: string[] = [];
    let bytes = 0;
    while (i < readable.length && (chunk.length === 0 || bytes + sizeOf.get(readable[i]!)! <= chunkBytes)) {
      bytes += sizeOf.get(readable[i]!)!;
      chunk.push(readable[i++]!);
    }
    const cat = yield { args: ["cat-file", "--batch"], input: Buffer.from(chunk.map((oid) => `${oid}\n`).join("")) };
    if (cat.status !== 0) throw failed("the pages' text", cat);
    let at = 0;
    for (const oid of chunk) {
      const eol = cat.stdout.indexOf(10, at);
      const header = /^([0-9a-f]+) blob (\d+)$/.exec(cat.stdout.subarray(at, eol).toString("latin1"));
      if (!header || header[1] !== oid) throw new Error(printable(`freshness: unexpected output from git cat-file for ${oid}`));
      const size = Number(header[2]);
      texts.set(oid, keep(cat.stdout.subarray(eol + 1, eol + 1 + size)));
      at = eol + 1 + size + 1;
    }
  }
  return texts;
}

/** The lines (from 1) of the file blame reads that name each candidate, where that's certain; null where it isn't. */
type NamingLines = (cands: Candidate[]) => Map<Candidate, number[] | null>;

const shifted = (lines: Map<Candidate, number[] | null>, by: number) => new Map([...lines].map(([c, at]) => [c, at && at.map((l) => l + by)] as const));

type Removal = { removed: string | null; commit: string | null };

/** Oldest removal first, the undated last, then by path. */
const byRemoval = (a: { removed: string | null; path: string }, b: { removed: string | null; path: string }) =>
  a.removed === b.removed ? (a.path < b.path ? -1 : a.path > b.path ? 1 : 0) : a.removed === null ? 1 : b.removed === null ? -1 : a.removed < b.removed ? -1 : 1;

/** Trees kept from one read to the next, by commit: a commit's tree never changes, nor does what was removed by then. */
interface TreesKept {
  get(sha: string): TreeIndex | undefined;
  set(sha: string, tree: TreeIndex): void;
}

/**
 * The rule for files a page names that are gone, at one HEAD (`commit`, whose files are `head`):
 * which of a page's references name a file that's gone (`page`), and when each went
 * (`removalOf`). `kept`: rule 1's trees from earlier reads (serve's, between page views).
 */
function goneRule(commit: string, head: TreeIndex, limits: { maxTrees: number; maxBlames: number }, failed: Failed, kept?: TreesKept) {
  // Blames, lookups of what was added since a line, and the trees they read, within one
  // budget: past it, a page is checked only at its newest change, and counted. Rule 1's trees
  // have their own cap, as before, so dating lines never leaves a page unchecked.
  let lineReads = 0;
  const lineRead = () => (lineReads < limits.maxBlames ? (lineReads++, true) : false);
  // Rule 1's trees are kept for the run (at most maxTrees); a line's, the LINE_TREES_KEPT most
  // recently used, so line dating holds at most that many more.
  const trees = new Map<string, TreeIndex>();
  const lineTrees = new Map<string, TreeIndex>();
  /** An old tree, read once: for rule 1 within `maxTrees`, for a line within the line budget; null past it. */
  function* treeAt(sha: string, forLine = false): GitSteps<TreeIndex | null> {
    const known = trees.get(sha) ?? kept?.get(sha);
    if (known) return known;
    const used = lineTrees.get(sha);
    if (used) {
      lineTrees.delete(sha); // most recently used: last to go
      lineTrees.set(sha, used);
      return used;
    }
    if (forLine ? !lineRead() : trees.size >= limits.maxTrees) return null;
    const t = yield* treeOf(sha, "an older tree", failed);
    if (!forLine) {
      trees.set(sha, t);
      kept?.set(sha, t);
    } else {
      lineTrees.set(sha, t);
      if (lineTrees.size > LINE_TREES_KEPT) lineTrees.delete(lineTrees.keys().next().value!);
    }
    return t;
  }

  let removed: TreeIndex | null | undefined;
  /** `wasThere`'s answers: a page can have one word ten thousand times. */
  const asked = new Map<string, boolean>();
  /**
   * Whether a command's word could name a file some commit removed, read from any page. Most words
   * that aren't in HEAD never were (`config/my-app.yaml`), and an old tree and a blame for each would
   * leave none for the rest: one read of what was removed answers for them all.
   */
  function* wasThere(c: Candidate): GitSteps<boolean> {
    if (removed === undefined) removed = kept?.get(`removed by ${commit}`);
    if (removed === undefined) {
      // separate: a merge can discard a file its second parent had.
      const log = yield { args: ["-c", "log.showSignature=false", "log", "--diff-merges=separate", "--no-renames", "--diff-filter=D", "--name-only", "-z", "--format=", commit] };
      // Where git can't say, any word could: each is read as a span is.
      removed = log.status === 0 ? indexTree(new Set(asBytes(log.stdout).split("\0").filter(Boolean))) : null;
      if (removed) kept?.set(`removed by ${commit}`, removed);
    }
    // Every reading of it, from whatever page, ends with this.
    const end = posix.normalize(c.text).replace(/^(?:\.\.\/)+/, "");
    let there = asked.get(end);
    if (there === undefined) asked.set(end, (there = !removed || (removed.byBase.get(posix.basename(end)) ?? []).some((f) => f === end || f.endsWith(`/${end}`))));
    return there;
  }

  /**
   * Whether `c`, read from the page at `path`, could name a file that's gone: nothing at HEAD, and, but for a link, something
   * some commit removed. A page none of whose references could needs no reading of its history.
   */
  function* mayBeGone(path: string, c: Candidate): GitSteps<boolean> {
    return !resolveIn(c, path, head) && (c.kind === "link" || (yield* wasThere(c)));
  }

  /**
   * Rules 2 and 3, for the candidates the page's newest content commit didn't resolve: each read
   * where a line naming it was written (blame: the line's commit, and the page's name there),
   * then in each commit since that added one of its readings. `dead` gains each file found, with
   * the commit that showed it; `named` is called for each reference these find something for.
   * False where any candidate couldn't be dated. `contents`: the page's text where it isn't
   * HEAD's (serve reads the checkout): a line HEAD doesn't have has no commit, and isn't dated.
   */
  function* byLines(p: GonePage, cands: Candidate[], linesOf: NamingLines, contents: Buffer | undefined, dead: Map<string, string>, named: () => void): GitSteps<boolean> {
    const path = gitPath(p.path);
    if (path === null) return false;
    // The lines first: a page none of whose references has a certain line spends no blame.
    const lines = linesOf(cands);
    if (![...lines.values()].some(Boolean) || !lineRead()) return false;
    // No ignore-revs file any config names (it would move lines to older commits):
    // --no-ignore-revs-file empties the list before git opens one, so a missing file (a global
    // setting, in a repository without it) can't stop the blame either. `-c
    // blame.ignoreRevsFile=` and `--ignore-revs-file=` both leave configured files to be opened
    // first. No textconv program. Names as their bytes (high bytes unquoted).
    const blame = yield {
      args: ["-c", "core.quotePath=false", "--literal-pathspecs", "blame", "--porcelain", "--no-textconv", "--no-ignore-revs-file", ...(contents ? ["--contents", "-"] : []), commit, "--", path],
      input: contents,
    };
    if (blame.status !== 0) return false; // a partial clone's missing blob, say
    const lineCommit: string[] = [];
    const nameAt = new Map<string, string>();
    let current = "";
    for (const line of blame.stdout.toString("latin1").split("\n")) {
      if (line.startsWith("\t")) continue;
      const header = /^([0-9a-f]{40}|[0-9a-f]{64}) \d+ (\d+)(?: \d+)?$/.exec(line);
      if (header) lineCommit[Number(header[2])] = current = header[1]!;
      else if (line.startsWith("filename ") && !nameAt.has(current)) nameAt.set(current, line.slice("filename ".length));
    }
    let dated = true;
    const byCommit = new Map<string, Set<Candidate>>();
    for (const c of cands) {
      const at = lines.get(c);
      if (!at) dated = false;
      for (const l of at ?? []) {
        const sha = lineCommit[l];
        // All zeros: a line of `contents` that HEAD doesn't have, written since.
        if (!sha || /^0+$/.test(sha)) dated = false;
        else byCommit.set(sha, (byCommit.get(sha) ?? new Set()).add(c));
      }
    }
    const found = (c: Candidate, name: string, t: TreeIndex, witness: string): boolean => {
      const then = resolveIn(c, name, t);
      if (!then) return false;
      named();
      if (then.kind === "file" && !head.files.has(then.path) && !dead.has(then.path)) dead.set(then.path, witness);
      return true;
    };
    for (const [sha, cs] of byCommit) {
      const name = nameAt.get(sha);
      // A name blame had to quote (a control character in it) isn't one to read from.
      const t = name === undefined || name.startsWith('"') ? null : yield* treeAt(sha, true);
      if (name === undefined || !t) {
        dated = false;
        continue;
      }
      const still = [...cs].filter((c) => !found(c, name, t, sha));
      const specs = [...new Set(still.flatMap((c) => readings(c, name)))];
      if (!specs.length) continue;
      if (!lineRead()) {
        dated = false;
        continue;
      }
      // Rule 3: commits since the line (its descendants) that added a reading. separate, whatever
      // log.diffMerges says: combined lists no additions, and a merge can bring a file in. No
      // log.follow: with one pathspec it would report the name a file was moved from.
      const log = yield {
        args: ["-c", "log.showSignature=false", "-c", "log.follow=false", "log", "--ancestry-path", "--diff-merges=separate", "--full-history", "--no-patch", "--no-renames", "--diff-filter=A", "--format=%H", `${sha}..${commit}`, "--", ...specs],
        magic: true,
      };
      if (log.status !== 0) {
        dated = false; // as a blame git refuses: this line is read by rule 1 only
        continue;
      }
      // The commits only: --diff-filter picks them, and no name (a file can be called anything) is read.
      const adders = [...new Set(log.stdout.toString("latin1").split("\n").filter((l) => COMMIT.test(l)))];
      // Each in its own tree: what a unique ending meant then, not across time. A link names one
      // file, so once found it's done; a span's ending can name another file in a later tree. A
      // line reads at most ADDER_TREES of them, so a common ending can't spend the run's budget.
      const pending = new Set(still);
      for (const [i, a] of adders.entries()) {
        if (!pending.size) break;
        if (i >= ADDER_TREES) {
          dated = false;
          break;
        }
        const ta = yield* treeAt(a, true);
        if (!ta) {
          dated = false;
          break;
        }
        for (const c of pending) if (found(c, name, ta, a) && c.kind === "link") pending.delete(c);
      }
    }
    return dated;
  }

  /**
   * A page's references, `candidates`: each resolved in HEAD, then (rule 1) at the page's newest
   * content commit, read from the name the page had there, then (rules 2 and 3) by their lines.
   * `names`: one names a file; `dead`: each file gone, with the commit that showed it; `dated`:
   * every reference rule 1 left was dated. Null past the cap on rule 1's trees: not checked.
   */
  function* page(p: GonePage, candidates: Candidate[], linesOf: NamingLines, contents?: Buffer): GitSteps<{ names: boolean; dead: Map<string, string>; dated: boolean } | null> {
    let names = false;
    const unresolved: Candidate[] = [];
    for (const c of candidates) {
      if (resolveIn(c, p.path, head)) names = true;
      else if (c.kind !== "word" || (yield* wasThere(c))) unresolved.push(c);
    }
    const dead = new Map<string, string>();
    let dated = true;
    if (unresolved.length) {
      // Rule 1: the page's newest content commit. Past the cap, the page is counted as not
      // checked: never left out silently.
      const old = yield* treeAt(p.latest);
      if (!old) return null;
      const later: Candidate[] = [];
      for (const c of unresolved) {
        // Read from the name the page had at that commit: a pure move since keeps what it meant.
        // Nothing there, or no one file (an ending two files had): dated by its line instead.
        const then = resolveIn(c, p.name, old);
        if (!then || then.kind === "ambiguous") later.push(c);
        if (!then) continue;
        names = true;
        // Dead: one file then, nothing now; and that file isn't anywhere now.
        if (then.kind === "file" && !head.files.has(then.path)) dead.set(then.path, p.latest);
      }
      if (later.length) dated = yield* byLines(p, later, linesOf, contents, dead, () => (names = true));
    }
    return { names, dead, dated };
  }

  // When each went, by the lookups that name a path: literally, and with signatures off, so a
  // signed commit can't run the repository's gpg.program. A name that isn't UTF-8 can't be passed.
  // Only the witness's descendants: a deletion before it, or on a line it doesn't descend from,
  // isn't this file's going.
  // - The first-parent line first: when the deletion reached the default branch. Its newest
  //   deletion, if that descends from the witness. (--ancestry-path can't say: under
  //   --first-parent it never walks the branch a merge brought the witness in on.)
  // - Then any descendant: a branch's own deletion before a merge brought it in, and only
  //   failing that a merge that discards a file its second parent had (a later merge of a branch
  //   cut before the deletion shows one too, so it comes last).
  const removal = new Map<string, Removal>();
  function* deletions(text: string, witness: string | null, how: string[]): GitSteps<{ sha: string; date: string } | undefined> {
    const log = yield {
      // --no-patch: --diff-merges asks for a patch, whose blobs a partial clone may lack.
      args: ["-c", "log.showSignature=false", "-c", "log.follow=false", "--literal-pathspecs", "log", "-1", ...how, "--full-history", "--no-patch", "--no-renames", "--diff-filter=D", "--format=%H %cs", witness === null ? commit : `${witness}..${commit}`, "--", text],
    };
    if (log.status !== 0) throw failed("when a file was removed", log);
    const m = /^([0-9a-f]+) (\d{4}-\d{2}-\d{2})$/m.exec(log.stdout.toString("utf8"));
    return m ? { sha: m[1]!, date: m[2]! } : undefined;
  }
  // The first-parent line's newest deletion of a path, once a path: the commits on that line that
  // descend from a witness are its newest ones, so if the newest deletion doesn't, none does.
  const lastOnLine = new Map<string, { sha: string; date: string } | undefined>();
  function* removalOf(path: string, witness: string): GitSteps<Removal> {
    const key = `${path}\0${witness}`;
    const known = removal.get(key);
    if (known) return known;
    const text = gitPath(path);
    let hit: { sha: string; date: string } | undefined;
    if (text !== null) {
      if (!lastOnLine.has(text)) lastOnLine.set(text, yield* deletions(text, null, ["--first-parent", "--diff-merges=first-parent"]));
      const onLine = lastOnLine.get(text);
      if (onLine && (yield { args: ["merge-base", "--is-ancestor", witness, onLine.sha] }).status === 0) hit = onLine;
      hit ??= yield* deletions(text, witness, ["--ancestry-path", "--no-merges"]);
      hit ??= yield* deletions(text, witness, ["--ancestry-path", "--diff-merges=separate"]);
    }
    const got = hit ? { removed: hit.date, commit: hit.sha.slice(0, 7) } : { removed: null, commit: null };
    removal.set(key, got);
    return got;
  }

  return { page, removalOf, mayBeGone };
}

function* gonePaths(commit: string, pages: GonePage[], prefix: string, limits: { chunkBytes: number; maxTrees: number; maxBlames: number }, failed: Failed): GitSteps<GoneReport> {
  // Names and ids only: `-l` would ask for every blob's size, and a partial clone lacks the ones
  // it never needed (git prints BAD). Sizes are asked for the pages alone.
  const ls = yield { args: ["ls-tree", "-r", "-z", commit] };
  if (ls.status !== 0) throw failed("HEAD's files", ls);
  const headEntries = parseTree(asBytes(ls.stdout));
  const head = indexTree(headEntries.map((e) => e.name));
  const oidOf = new Map(headEntries.map((e) => [e.name, e.oid]));
  const texts = yield* blobTexts(pages.map((p) => oidOf.get(p.path)!), limits.chunkBytes, failed, (bytes) => bytes.toString("utf8"));
  const readable = pages.filter((p) => texts.has(oidOf.get(p.path)!));
  let unchecked = pages.length - readable.length;

  const rule = goneRule(commit, head, limits, failed);
  let naming = 0;
  let undated = 0;
  const found: { path: string; dead: Map<string, string> }[] = []; // each dead file, with the commit that showed it
  for (const p of readable) {
    const text = texts.get(oidOf.get(p.path)!)!;
    const span = frontmatterSpan(text);
    const bodyStart = span ? span.bodyStart : 0;
    const body = text.slice(bodyStart);
    const candidates = candidatesIn(body);
    if (!candidates.length) continue;
    // The body's lines as the file's, after the frontmatter's. A lone CR is a line end to
    // commonmark.js and not to blame: the numbers wouldn't agree.
    const offset = text.slice(0, bodyStart).split("\n").length - 1;
    const linesOf: NamingLines = (cs) => (/\r(?!\n)/.test(text) ? new Map(cs.map((c) => [c, null])) : shifted(namingLines(body, cs), offset));
    const got = yield* rule.page(p, candidates, linesOf);
    if (!got) {
      unchecked++;
      continue;
    }
    if (!got.dated) undated++;
    if (got.names) naming++;
    if (got.dead.size) found.push({ path: p.path, dead: got.dead });
  }

  const reported: { path: string; plan: boolean; files: { path: string; removed: string | null; commit: string | null }[] }[] = [];
  for (const f of found) {
    const files = [];
    for (const [d, witness] of f.dead) files.push({ path: asText(d), ...(yield* rule.removalOf(d, witness)) });
    reported.push({ path: asText(f.path.slice(prefix.length)), plan: isPlan(asText(f.path)), files: files.sort(byRemoval) });
  }
  return {
    naming,
    unchecked,
    undated,
    pages: reported
      .map((p) => ({ ...p, removed: p.files[0]!.removed }))
      .sort(byRemoval)
      .map(({ path, plan, files }) => ({ path, plan, files })),
  };
}

/**
 * A latin1 name as UTF-8 text git can be given, or null: where it isn't UTF-8 (an argument would
 * change its bytes), or holds a NUL (no argument can; a link's `%00` decodes to one).
 */
function gitPath(name: string): string | null {
  const text = Buffer.from(name, "latin1").toString("utf8");
  return !text.includes("\0") && Buffer.from(text, "utf8").equals(Buffer.from(name, "latin1")) ? text : null;
}

/**
 * A candidate's readings from a page named `page`, as pathspecs, each with its magic: what
 * `resolveIn` would look for, and only where it would (no reading that climbs above the top).
 * A span's unique ending is a glob: `SPAN_PATH` lets a span hold no glob character.
 */
function readings(c: Candidate, page: string): string[] {
  const exact = (p: string | null) => {
    // Never the top: an empty literal pathspec would match every path.
    const text = p === null || p === "" ? null : gitPath(p);
    return text === null ? [] : [`:(literal)${text}`];
  };
  if (c.kind === "link") return exact(linkPath(page, c.text));
  const top = inside(posix.normalize(c.text));
  const ending = top !== null && !/[*?[\]\\]/.test(top) ? gitPath(top) : null;
  return [...exact(inside(posix.normalize(posix.join(posix.dirname(page), c.text)))), ...exact(top), ...(ending === null ? [] : [`:(glob)**/${ending}`])];
}

/** HEAD's tree, the files removed by then, and rule 1's trees between page views, the last few: room for two repositories' turns. */
const TREES = new Map<string, TreeIndex>();
const TREES_KEPT = 6;
const KEPT: TreesKept = {
  get(sha) {
    const t = TREES.get(sha);
    if (t) {
      TREES.delete(sha); // most recently used: last to go
      TREES.set(sha, t);
    }
    return t;
  },
  set(sha, t) {
    TREES.set(sha, t);
    while (TREES.size > TREES_KEPT) TREES.delete(TREES.keys().next().value!);
  },
};

/** One page's reads in its rail: a page is read on every view, so fewer than a run's. */
const RAIL_LIMITS = { maxTrees: 2, maxBlames: 60 };

/**
 * The page's newest content change on the first-parent chain, and its name there, following moves:
 * a move that changed nothing, or a change of mode alone, isn't one (freshness finds gone files
 * from the same one). Null where git has none.
 */
async function newestContent(git: GitRunner, root: string, head: string, pagePath: string): Promise<{ sha: string; name: string } | null> {
  // NUL-separated, so a name git would quote on a line (a quote, a backslash, a control
  // character) comes as it is: `\x01<sha>`, then each raw line's `:<mode> <mode> <old> <new>
  // <status>` (after a line end), then its path, and a rename's or copy's second path.
  let sha = "";
  let change: { old: string; now: string; status: string; paths: string[] } | null = null;
  let found: { sha: string; name: string } | null = null;
  await git.lines(
    root,
    ["log", "-z", "--first-parent", "--follow", "--relative", "--raw", "--no-abbrev", "--format=%x01%H", head, "--", pagePath],
    (record) => {
      if (record.startsWith("\x01")) {
        sha = record.slice(1);
        change = null;
        return true;
      }
      const header = /^\n?:\d{6} \d{6} ([0-9a-f]+) ([0-9a-f]+) ([A-Z])\d*$/.exec(record);
      if (header) {
        change = { old: header[1]!, now: header[2]!, status: header[3]!, paths: [] };
        return true;
      }
      if (!change) return true;
      const c: { old: string; now: string; status: string; paths: string[] } = change;
      c.paths.push(record);
      if (c.paths.length < (c.status === "R" || c.status === "C" ? 2 : 1)) return true;
      change = null;
      if (!/^[0-9a-f]{40,64}$/.test(sha) || c.status === "D" || c.old === c.now) return true;
      found = { sha, name: c.paths.at(-1)! };
      return false;
    },
    "\0",
  );
  return found;
}

/**
 * Where each line of `shown`, a text redaction has been over, is in `raw` (both from 0); null for a line it changed, or whose
 * place isn't certain. The lines it left keep their order, so they're laid out in `raw` as early as they can be, then as late: a
 * line both put at one place is there. So a hidden line with a shown one's very words doesn't make that one's place uncertain,
 * unless nothing but such lines is between them.
 */
function keptLines(raw: string[], shown: string[]): (number | null)[] {
  const lay = (raw: string[], shown: string[]) => {
    // Each line's places, the last first, so the next is popped.
    const places = new Map<string, number[]>();
    for (let i = raw.length - 1; i >= 0; i--) {
      const at = places.get(raw[i]!);
      if (at) at.push(i);
      else places.set(raw[i]!, [i]);
    }
    let from = 0;
    return shown.map((line) => {
      const left = places.get(line) ?? [];
      while (left.length && left.at(-1)! < from) left.pop();
      const at = left.pop();
      if (at === undefined) return null;
      from = at + 1;
      return at;
    });
  };
  const early = lay(raw, shown);
  const late = lay(raw.toReversed(), shown.toReversed()).reverse();
  return early.map((at, i) => (at !== null && late[i] !== null && raw.length - 1 - late[i]! === at ? at : null));
}

export interface GoneFile {
  path: string;
  removed: string | null;
  commit: string | null;
}

/** A read the rail couldn't make: the page isn't checked. */
class Unread extends Error {}

/**
 * The files one page names that are gone, by `freshness`'s rule (`goneRule`), for its rail in
 * `docsworth serve`. The references are read from `shown`, the body as its reader is shown it,
 * never the raw file, and dated by the lines of `raw`, the page's file in the checkout (null where
 * it couldn't be read as the page loaded). Where redaction left the body as it is, those are the
 * same lines. Otherwise a reference's line is where `keptLines` finds it: a line redaction changed, or one
 * whose place isn't certain, has none, and the reference is checked at the page's newest change alone
 * (`undated`). `pagePath` is from `root`.
 */
export async function goneFiles(
  git: GitRunner,
  root: string,
  pagePath: string,
  raw: string | null,
  shown: string,
): Promise<{ checked: true; files: GoneFile[]; undated: boolean } | { checked: false; why: string }> {
  const at = await checkoutOf(git, root);
  if (!at) return { checked: false, why: await noHistory(git, root) };
  const latest = await newestContent(git, root, at.head, pagePath);
  if (!latest) return { checked: false, why: "git has no commit of this page" };
  const candidates = candidatesIn(shown);
  if (!candidates.length) return { checked: true, files: [], undated: false };
  const p: GonePage = { path: latin1(at.prefix + pagePath), latest: latest.sha, name: latin1(at.prefix + latest.name) };

  const bodyStart = raw === null ? 0 : (frontmatterSpan(raw)?.bodyStart ?? 0);
  const linesOf: NamingLines = (cs) => {
    // A lone CR ends a line to commonmark.js, which counts the shown text's, and not to blame.
    if (raw === null || /\r(?!\n)/.test(shown)) return new Map(cs.map((c) => [c, null]));
    const offset = raw.slice(0, bodyStart).split("\n").length - 1;
    const named = namingLines(shown, cs);
    const body = raw.slice(bodyStart);
    if (body === shown) return shifted(named, offset);
    const at = keptLines(body.split("\n"), shown.split("\n"));
    return new Map([...named].map(([c, lines]) => [c, lines?.every((l) => at[l - 1] !== null) ? lines.map((l) => at[l - 1]! + 1 + offset) : null] as const));
  };

  const failed: Failed = (what) => new Unread(what);
  function* steps(): GitSteps<{ checked: true; files: GoneFile[]; undated: boolean } | null> {
    let head = KEPT.get(at!.head);
    if (!head) KEPT.set(at!.head, (head = yield* treeOf(at!.head, "HEAD's files", failed)));
    const rule = goneRule(at!.head, head, RAIL_LIMITS, failed, KEPT);
    const got = yield* rule.page(p, candidates, linesOf, raw === null ? undefined : Buffer.from(raw, "utf8"));
    if (!got) return null;
    const files: GoneFile[] = [];
    for (const [d, witness] of got.dead) files.push({ path: asText(d), ...(yield* rule.removalOf(d, witness)) });
    return { checked: true, files: files.sort(byRemoval), undated: !got.dated };
  }
  try {
    return (await runAsync(git, at.top, steps())) ?? { checked: false, why: "its history is more than one view reads" };
  } catch (e) {
    if (e instanceof Unread) return { checked: false, why: `git couldn't read ${e.message}` };
    throw e;
  }
}

/** A page to look for gone files in: its path from the root, its file (null where it can't be read), and its body as its reader is shown it. */
export interface NamingPage {
  path: string;
  raw: string | null;
  shown: string;
}

/**
 * What `goneNamed` found in a page, by HEAD and both its texts. An agent's `read` waits a second at most, and a long history can take
 * longer: what was asked goes on, and the next read has it. One still being asked is shared.
 */
const NAMED = new Map<string, Promise<GoneFile[]>>();
const NAMED_KEPT = 500;
/**
 * The look at a checkout's HEAD under way, by its top; the next waits for it. The first after a commit reads HEAD's files and all that
 * was ever removed, and the rest find both kept: on a shared server, ten people's agents don't each read the whole history.
 */
const LOOKING = new Map<string, Promise<unknown>>();

/**
 * The files each of `pages` names that are gone, by the rail's rule (`goneFiles`), for what says so in passing: an agent's `read`,
 * `docsworth verify` and `docsworth alerts`. None where git can't say, so an empty list never means that every file is there. Git is
 * asked nothing where no page names a path, and nothing of a page's own history unless a path it names could be gone. It never fails.
 */
export async function goneNamed(git: GitRunner, root: string, pages: NamingPage[]): Promise<GoneFile[][]> {
  const none = pages.map((): GoneFile[] => []);
  try {
    const named = pages.map((p) => candidatesIn(p.shown));
    if (!named.some((cs) => cs.length)) return none;
    const at = await checkoutOf(git, root);
    if (!at) return none;
    const failed: Failed = (what) => new Unread(what);
    const look = async (i: number): Promise<GoneFile[]> => {
      const { path, raw, shown } = pages[i]!;
      function* couldBe(): GitSteps<boolean> {
        let head = KEPT.get(at!.head);
        if (!head) KEPT.set(at!.head, (head = yield* treeOf(at!.head, "HEAD's files", failed)));
        const rule = goneRule(at!.head, head, RAIL_LIMITS, failed, KEPT);
        for (const c of named[i]!) if (yield* rule.mayBeGone(latin1(at!.prefix + path), c)) return true;
        return false;
      }
      const could = (LOOKING.get(at.top) ?? Promise.resolve()).then(() => runAsync(git, at.top, couldBe()));
      LOOKING.set(at.top, could.catch(() => {}));
      if (!(await could)) return [];
      const got = await goneFiles(git, root, path, raw, shown);
      if (!got.checked) throw new Unread(got.why);
      return got.files;
    };
    const out: GoneFile[][] = [];
    for (const [i, p] of pages.entries()) {
      const key = createHash("sha256").update(JSON.stringify([at.top, at.head, at.prefix + p.path, p.raw, p.shown])).digest("hex");
      let found = named[i]!.length ? NAMED.get(key) : Promise.resolve([]);
      if (!found) {
        NAMED.set(key, (found = look(i)));
        found.catch(() => NAMED.delete(key)); // git couldn't say this time: the next one asks again
        while (NAMED.size > NAMED_KEPT) NAMED.delete(NAMED.keys().next().value!);
      }
      out.push(await found.catch(() => []));
    }
    return out;
  } catch {
    return none;
  }
}

/** `goneNamed` for the pages at `paths` as their files are now, by path: only those that name one. */
export async function goneInFiles(root: string, paths: string[]): Promise<Map<string, GoneFile[]>> {
  const pages = [...new Set(paths)].flatMap((path) => {
    try {
      const raw = readFileSync(join(root, path), "utf8");
      return [{ path, raw, shown: raw.slice(frontmatterSpan(raw)?.bodyStart ?? 0) }];
    } catch {
      return []; // gone since it was listed
    }
  });
  const found = await goneNamed(GIT, root, pages);
  return new Map(pages.flatMap(({ path }, i) => (found[i]!.length ? [[path, found[i]!] as const] : [])));
}

/** Folders that hold plans and specs, and the words a plan's or spec's file name is or starts or ends with. */
const PLAN_DIR = /^(?:sdlc|plans?|specs?|rfcs?|proposals?)$/i;
const PLAN_NAME = /^(?:plan|spec|intent|rfc|proposal)(?:[-_.].*)?$|[-_.](?:plan|spec|intent|rfc|proposal)$/i;

/** Whether a page, by its path from the repository's top, is a plan or spec: their files are often meant to go. */
export function isPlan(path: string): boolean {
  const segs = path.split("/");
  const name = segs.pop()!.replace(PAGE, "");
  return segs.some((s) => PLAN_DIR.test(s)) || PLAN_NAME.test(name);
}

/** Page dates from git, by folder, with review dates where the pages carry them. */
export function freshness(dirArg: string, opts: FreshnessOptions): Freshness {
  const period = opts.olderThan ?? "365d";
  const dur = parseDuration(period);
  if (!dur) throw new FreshnessError(`--older-than \`${period}\` isn't a period: a number and d, w, m or y, such as 365d or 6m`);
  const dir = resolve(dirArg);
  if (!existsSync(dir)) throw new FreshnessError(`no directory at ${dirArg}`);
  if (!statSync(dir).isDirectory()) throw new FreshnessError(`${dirArg} is a file: freshness reads a folder of pages`);

  const ver = gitAt(dir, ["--version"]);
  if (ver.error) throw new FreshnessError(`freshness runs git, which didn't start: ${ver.error.message}`);
  const version = parseGitVersion(ver.stdout);
  if (!version) throw new FreshnessError(`freshness couldn't read git's version from \`${ver.stdout.trim()}\``);
  if (!atLeast(version, 2, 31)) throw new FreshnessError(`freshness needs git 2.31 or later, and this is ${versionText(version)}`);

  const top = gitAt(dir, ["rev-parse", "--show-toplevel"], NO_FETCH);
  if (top.status !== 0 || !top.stdout.trim()) {
    // Git's own reason when it isn't "no repository here": a safe.directory refusal, a broken .git.
    // All of it, on one line: a safe.directory refusal ends with the command that fixes it.
    const said = top.stderr.split("\n").map((l) => l.trim()).filter(Boolean).join(" ");
    if (said && !/not a git repository/i.test(said)) throw new FreshnessError(`couldn't open the repository ${dirArg} is in: git says \`${said}\``);
    throw new FreshnessError(`${dirArg} isn't in a git repository: freshness dates pages by their commits`);
  }
  const repo = realpathSync(top.stdout.replace(/\n$/, ""));
  // Before anything reads an object: a git that would fetch a missing one isn't run on a partial clone.
  const config = gitAt(dir, ["config", "--get-regexp", "^(extensions\\.partialclone|remote\\..*\\.(promisor|partialclonefilter))$"]);
  const partial = isPartialClone(config.stdout);
  if (partial && !honoursNoLazyFetch(version))
    throw new FreshnessError(`${dirArg} is in a partial clone, and git ${versionText(version)} can't be kept from fetching what it lacks (2.44.1, 2.45.1, and 2.46 or later can): upgrade git, or run freshness on a full clone`);
  if (gitAt(dir, ["rev-parse", "--is-shallow-repository"], NO_FETCH).stdout.trim() === "true")
    throw new FreshnessError(`${dirArg} is in a shallow clone, whose oldest commit would date every page it holds: run \`git fetch --unshallow\` first`);
  // One commit for everything after, so a commit made meanwhile can't mix two snapshots.
  const head = gitAt(dir, ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"], NO_FETCH);
  if (head.status !== 0) throw new FreshnessError(`${dirArg} is in a repository with no commits yet`);
  const commit = head.stdout.trim();

  const failed = (what: string, r: { error?: Error; stderr: Buffer }) =>
    new FreshnessError(
      r.error
        ? `couldn't read ${what}: ${(r.error as NodeJS.ErrnoException).code === "ENOBUFS" ? `it's over the ${GIT_OUTPUT_MAX >> 20} MB freshness reads` : r.error.message}`
        : `couldn't read ${what}: git says \`${r.stderr.toString("utf8").trim().split("\n").at(-1)}\`` +
          (partial ? "; in a partial clone, that's an object freshness won't fetch: run it on a full clone" : ""),
    );

  // From `dir`, ls-tree lists only what's under it; --full-name keeps the paths repo-relative.
  const prefix = asBytes(gitBytesAt(dir, ["rev-parse", "--show-prefix"], NO_FETCH).stdout).replace(/\n$/, "");
  const tree = gitBytesAt(dir, ["ls-tree", "-r", "-z", "--full-name", commit], NO_FETCH);
  if (tree.status !== 0) throw failed("HEAD's files", tree);
  const paths: string[] = [];
  const aside: string[] = [];
  for (const line of asBytes(tree.stdout).split("\0")) {
    const m = /^(\d{6}) (\w+) [0-9a-f]+\t([\s\S]*)$/.exec(line);
    // Regular files only: no symbolic links (120000), no submodules (commit).
    if (!m || m[2] !== "blob" || (m[1] !== "100644" && m[1] !== "100755") || !m[3]!.startsWith(prefix)) continue;
    const kind = kindOf(m[3]!.slice(prefix.length));
    if (kind === "page") paths.push(m[3]!);
    else if (kind) aside.push(asText(m[3]!.slice(prefix.length)));
  }

  // --diff-merges=first-parent spells out what --first-parent implies from git 2.31, the oldest
  // accepted: each merge against its first parent. No test can tell it's there, by design.
  const log = gitBytesAt(
    repo,
    ["-c", "log.showSignature=false", "log", "-z", "--first-parent", "--diff-merges=first-parent", "--full-history", "--topo-order", "--root", "--no-renames", "--raw", "--no-abbrev", "--format=dw:%H %cs", commit, "--", PATHSPEC],
    NO_FETCH,
  );
  if (log.status !== 0) throw failed("the history", log);
  const chunkBytes = opts.chunkBytes ?? CHUNK_BYTES;
  const changed = changesOf(paths, parseLog(asBytes(log.stdout)));
  const dated = runSync(repo, datePages(changed, chunkBytes, failed));

  const today = utcToday(opts.now);
  const cutoff = formatDate(subtractDuration(today, dur));
  const pages: (Dated & { path: string; sha: string })[] = paths.map((path, i) => ({
    path,
    segs: path.slice(prefix.length).split("/"),
    date: dated[i]!.date,
    sha: dated[i]!.sha,
    unchanged: dated[i]!.date < cutoff,
  }));

  const realTop = realpathSync(repo, { encoding: "buffer" });
  const reviews: FreshnessReport["review_dates"] = {};
  const fms = pages.map((p) => frontmatterOf(realTop, p.path));
  const verified = reviewDates(repo, fms, opts.now);
  for (const [i, fm] of fms.entries()) {
    if (!fm) continue;
    if (fm.last_verified !== undefined && fm.review_every !== undefined && fm.status !== "deprecated") {
      const sla = computeSla(verified[i] ?? fm.last_verified, fm.review_every, opts.now, 0);
      if (sla.due) {
        const d = (reviews.docsworth ??= { pages: 0, past_due: 0 });
        d.pages++;
        if (sla.state === "overdue") d.past_due++;
      }
    }
    if (fm.last_reviewed_on !== undefined) {
      const t = (reviews.tech_docs ??= { pages: 0, past_due: 0, unread: 0 });
      t.pages++;
      const due = techDocsDue(fm.last_reviewed_on, fm.review_in);
      if (!due) t.unread++;
      else if (daysBetween(today, due) < 0) t.past_due++;
    }
  }

  const byCommit = new Map<string, { date: string; pages: number }>();
  for (const p of pages) if (!p.unchanged) byCommit.set(p.sha, { date: p.date, pages: (byCommit.get(p.sha)?.pages ?? 0) + 1 });
  const bulk = [...byCommit.entries()]
    .filter(([, c]) => c.pages >= BULK_PAGES && c.pages >= BULK_SHARE * pages.length)
    .sort(([, a], [, b]) => b.pages - a.pages || (a.date < b.date ? 1 : a.date > b.date ? -1 : 0))
    .slice(0, BULK_SHOWN)
    .map(([sha, c]) => {
      // log.showSignature would have git run the repository's gpg.program on a signed commit.
      const subject = gitBytesAt(repo, ["-c", "log.showSignature=false", "show", "-s", "--format=%s", sha], NO_FETCH).stdout.toString("utf8").split("\n")[0]!;
      return { commit: sha.slice(0, 7), date: c.date, pages: c.pages, subject };
    });

  const treeCap = opts.maxTrees ?? MAX_TREES;
  const blameCap = opts.maxBlames ?? MAX_BLAMES;
  const gone = runSync(
    repo,
    gonePaths(
      commit,
      paths.map((path, i) => ({ path, latest: changed[i]!.latest, name: changed[i]!.name })),
      prefix,
      { chunkBytes, maxTrees: treeCap, maxBlames: blameCap },
      failed,
    ),
  );

  const files = pages
    .map((p) => ({ path: asText(p.path.slice(prefix.length)), changed: p.date }))
    .sort((a, b) => (a.changed !== b.changed ? (a.changed < b.changed ? -1 : 1) : a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return {
    repo,
    aside,
    treeCap,
    blameCap,
    report: {
      as_of: formatDate(today),
      dir: asText(prefix).replace(/\/$/, "") || ".",
      older_than: period,
      cutoff,
      pages: pages.length,
      unchanged: pages.filter((p) => p.unchanged).length,
      folders: folderRows(pages),
      files,
      review_dates: reviews,
      bulk,
      gone,
    },
  };
}

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const PERIOD_WORDS: Record<DurationUnit, string> = { d: "day", w: "week", m: "month", y: "year" };
const periodText = (period: string) => {
  const d = parseDuration(period)!;
  return plural(d.n, PERIOD_WORDS[d.unit]);
};

/** A word as a shell reads it: quoted unless it's plainly safe. */
const shellWord = (s: string) => (/^[\w@%+=:,./-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`);

/**
 * What Docsworth would add, and the commands that adopt this folder, naming the repository
 * unless it's `cwd`. A folder init won't take as a knowledge root isn't offered to it.
 */
export function adoptionLines(run: Freshness, cwd: string): string[] {
  // The repository as the shorter of its relative and absolute paths, or nothing when it's cwd.
  const rel = relative(cwd, run.repo);
  const at = rel.length <= run.repo.length ? rel : run.repo;
  const repo = at === "" ? "" : ` ${shellWord(at)}`;
  if (existsSync(join(run.repo, CONFIG_PATH)))
    return [`This repository is set up for Docsworth: \`docsworth stale${repo}\` lists the pages past their review dates, and \`docsworth coverage${repo}\` shows them by team.`];
  const lines = ["Docsworth gives each page an owning team and a review date, and agents cite only pages verified within it."];
  // The folder to offer init: `dir`, or at the repository's top, the folder there holding most of
  // the pages. Plain `init` would start a `knowledge` folder, and adopt would read none of them.
  let folder = run.report.dir;
  let lead = "To try it on this folder:";
  if (folder === ".") {
    const counts = new Map<string, number>();
    for (const f of run.report.files) {
      const slash = f.path.indexOf("/");
      if (slash > 0) counts.set(f.path.slice(0, slash), (counts.get(f.path.slice(0, slash)) ?? 0) + 1);
    }
    const [top, n] = [...counts].sort(([a, x], [b, y]) => y - x || (a < b ? -1 : 1))[0] ?? ["", 0];
    if (2 * n <= run.report.pages) {
      lines.push("To try it, name the folder that holds your pages:", `  docsworth init${repo} --knowledge-root <folder> --team <your-team>`, `  docsworth adopt${repo}`);
      folder = "";
    } else {
      folder = top;
      lead = `To try it on ${top}/, which holds ${n} of these pages:`;
    }
  }
  if (folder) {
    const checked = knowledgeRootCheck(folder);
    const which = folder === run.report.dir ? "this folder" : `${folder}/`;
    if ("problem" in checked) lines.push(`To try it on ${which}, \`docsworth init\` can't take it as it's named: ${checked.problem}.`);
    else lines.push(lead, `  docsworth init${repo} --knowledge-root ${shellWord(checked.root)} --team <your-team>`, `  docsworth adopt${repo}`);
  }
  // adopt reads `*.md` only, as its walk spells it: case and all.
  const notMd = run.report.files.filter((f) => !f.path.endsWith(".md")).length;
  if (notMd === 1) lines.push("1 of these pages isn't a `.md` file, which adopt doesn't read.");
  else if (notMd > 1) lines.push(`${notMd} of these pages aren't \`.md\` files, which adopt doesn't read.`);
  return lines;
}

/** A gone file as it's printed: when it went, and the commit to look at. */
const goneFile = (f: GoneFile, more = 0) => `${f.path}${more ? ` and ${more} more` : ""}, ${f.removed ? `removed ${f.removed} (${f.commit})` : "its removal not found"}`;

/** What `docsworth verify` says, under its count, of the pages it verified that name a file that's gone. It verifies them all the same: that's for their owner to judge. */
export function goneLines(found: Map<string, GoneFile[]>): string[] {
  if (!found.size) return [];
  const files = [...found].flatMap(([page, gone]) => gone.map((f) => `  ${page}: ${goneFile(f)}`));
  return [`${plural(found.size, "page")} ${found.size === 1 ? "names" : "name"} a file that's gone, so a step that uses it will fail:`, ...files];
}

/** The report as text, every line escaped for a terminal: names and subjects come from the repository. */
export function formatFreshness(run: Freshness, adoption: string[]): string {
  const r = run.report;
  const aside = run.aside.length > 1 ? `, ${run.aside.length} files like ${run.aside[0]} aside` : run.aside.length ? `, ${run.aside[0]} aside` : "";
  const where = `${r.dir === "." ? `in ${basename(run.repo)}` : `under ${r.dir}`}${aside}`;
  if (r.pages === 0) return printable(`0 pages ${where}.`);
  const pct = Math.round((100 * r.unchanged) / r.pages);
  const out = [`${plural(r.pages, "page")} ${where}: ${r.unchanged} (${pct}%) whose text no commit has changed in over ${periodText(r.older_than)} (last changed before ${r.cutoff}).`, ""];

  const shown = r.folders.slice(0, FOLDERS_SHOWN);
  const width = Math.max("folder".length, ...shown.map((f) => f.folder.length));
  out.push(`${"folder".padEnd(width)}  pages  unchanged  oldest      newest`);
  for (const f of shown) out.push(`${f.folder.padEnd(width)}  ${String(f.pages).padStart(5)}  ${String(f.unchanged).padStart(9)}  ${f.oldest}  ${f.newest}`);
  if (r.folders.length > shown.length) out.push(`… and ${plural(r.folders.length - shown.length, "more folder")} (--json lists them all)`);

  const oldest = r.files[0]!;
  out.push("", `Oldest: ${oldest.path}, unchanged since ${oldest.changed}.`);
  const g = r.gone;
  const verb = (n: number) => (n === 1 ? "names" : "name");
  out.push("");
  const list = (pages: typeof g.pages, more: (n: number) => string) => {
    for (const p of pages.slice(0, GONE_SHOWN)) {
      const [first, ...rest] = p.files;
      out.push(`  ${p.path}: ${goneFile(first!, rest.length)}`);
    }
    if (pages.length > GONE_SHOWN) out.push(`… and ${more(pages.length - GONE_SHOWN)} (--json lists them all)`);
  };
  // Plans and specs apart: the files a plan names were often meant to go.
  const others = g.pages.filter((p) => !p.plan);
  const plans = g.pages.filter((p) => p.plan);
  if (others.length) {
    out.push(`${plural(others.length, "page")} ${verb(others.length)} a file that's gone:`);
    list(others, (n) => plural(n, "more page"));
  }
  if (plans.length) {
    out.push(`${plural(plans.length, "plan or spec", "plans or specs")} ${verb(plans.length)} a file that's gone, which a plan may have meant to remove:`);
    list(plans, (n) => `${n} more`);
    if (!others.length) out.push("No other page names a file that's gone.");
  }
  if (!g.pages.length) {
    if (g.naming) out.push(`${plural(g.naming, "page")} ${verb(g.naming)} a file in the repository; none of those files is gone.`);
    else out.push("None of these pages names a file in the repository.");
  }
  if (g.unchecked) out.push(`(${plural(g.unchecked, "page")} not checked: over ${PAGE_READ_MAX >> 20} MB, or past ${run.treeCap} old trees)`);
  if (g.undated) {
    const its = g.undated === 1 ? "its" : "their";
    out.push(`(${plural(g.undated, "page")} checked only at ${its} newest change: git couldn't date ${its} lines, or the run's ${run.blameCap} line reads were spent)`);
  }
  const { docsworth, tech_docs } = r.review_dates;
  if (docsworth) out.push(`Review dates (last_verified + review_every): ${plural(docsworth.pages, "page")} carry them; ${docsworth.past_due} past due.`);
  if (tech_docs)
    out.push(
      `Review dates (tech-docs' last_reviewed_on + review_in): ${plural(tech_docs.pages, "page")} carry them; ${tech_docs.past_due} past due` +
        (tech_docs.unread ? `, ${tech_docs.unread} with no review_in freshness reads.` : "."),
    );
  for (const b of r.bulk) out.push(`Bulk change: ${b.commit} (${b.date}, "${b.subject}") is the last change to the text of ${b.pages} of these pages.`);
  if (r.bulk.length) out.push("A reformat or a bulk edit makes every page it touches look changed: git can't tell an edit from a rewrite.");
  out.push(
    "Git dates changes, not reviews: an unchanged page may still be right. A page moved without edits, or whose frontmatter alone changed, keeps its date. A page that names a file that's gone points at something that isn't there.",
  );
  if (adoption.length) out.push("", ...adoption);
  return out.map(printable).join("\n");
}
