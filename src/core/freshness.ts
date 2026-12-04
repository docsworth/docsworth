import { closeSync, existsSync, openSync, readSync, realpathSync, statSync } from "node:fs";
import { basename, join, relative, resolve, sep } from "node:path";
import { CONFIG_PATH } from "./config.js";
import { addDuration, daysBetween, type Duration, type DurationUnit, formatDate, parseDate, parseDuration, subtractDuration, utcToday } from "./duration.js";
import { UserError } from "./errors.js";
import { splitFrontmatter } from "./frontmatter.js";
import { GIT_OUTPUT_MAX, gitAt, gitBytesAt } from "./git.js";
import { knowledgeRootCheck } from "./init.js";
import { printable } from "./printable.js";
import { computeSla } from "./sla.js";

// `docsworth freshness`: how long since each page of a docs folder changed, from git alone.
// No init, no config, no frontmatter: it runs on any repository's docs, so a reader can check
// a number about their own docs in a minute. Read-only: it runs git with lazy fetching off,
// and reads page files only inside the repository.
//
// A page's date is when its content last changed on the checked-out branch: the first-parent
// chain, each commit against its first parent, so a merge lands as one change. A pure move
// between markdown files keeps the page's date.

export class FreshnessError extends UserError {}

export interface FreshnessOptions {
  now: Date;
  /** A page unchanged for longer than this is counted (Docsworth's period grammar); default 365d. */
  olderThan?: string;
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
}

export interface Freshness {
  report: FreshnessReport;
  /** The repository's top, by real path. */
  repo: string;
}

const PAGE = /\.(md|mdx|markdown|md\.erb)$/i;
/** A repository's own files, not docs pages, in any folder (the hand count's rule). */
const REPO_FILES = new Set(["README", "CHANGELOG", "LICENSE", "CONTRIBUTING", "CODE_OF_CONDUCT", "SECURITY", "AGENTS", "CLAUDE"]);
/** Every markdown file in the repository, so a move into `dir` from elsewhere is seen. */
const PATHSPECS = ["md", "mdx", "markdown", "md.erb"].map((ext) => `:(glob,icase)**/*.${ext}`);
/** On every git call: a missing object is an error, never a fetch (git 2.44.1, 2.45.1, 2.46+). */
const NO_FETCH = { GIT_NO_LAZY_FETCH: "1" };
/** Frontmatter is at most 16 KB (FRONTMATTER_MAX), and the delimiters fit in the rest. */
const FRONTMATTER_READ = 20 * 1024;
/** A bulk commit is the last change to at least this many pages, and this share of them all. */
const BULK_PAGES = 10;
const BULK_SHARE = 0.2;
const BULK_SHOWN = 3;
export const FOLDERS_SHOWN = 15;

// Names cross from git as bytes: one character per byte (latin1) is exact whatever the
// encoding, so two names that differ only in invalid UTF-8 stay two names. The rules below
// test only ASCII (`/`, extensions, file names, a leading dot), which latin1 keeps as it is.
const asBytes = (b: Buffer) => b.toString("latin1");
/** A name as text to print: UTF-8, any invalid byte as U+FFFD. */
const asText = (name: string) => Buffer.from(name, "latin1").toString("utf8");

export interface GitVersion {
  major: number;
  minor: number;
  patch: number;
}

/** `git --version`'s output as numbers, or null: `git version 2.39.5 (Apple Git-154)` is 2.39.5. */
export function parseGitVersion(out: string): GitVersion | null {
  const m = /^git version (\d+)\.(\d+)(?:\.(\d+))?/.exec(out.trim());
  return m ? { major: Number(m[1]), minor: Number(m[2]), patch: Number(m[3] ?? 0) } : null;
}

const atLeast = (v: GitVersion, major: number, minor: number, patch = 0) =>
  v.major !== major ? v.major > major : v.minor !== minor ? v.minor > minor : v.patch >= patch;
const versionText = (v: GitVersion) => `${v.major}.${v.minor}.${v.patch}`;

/**
 * Whether git honours GIT_NO_LAZY_FETCH where it fetches a missing object (promisor-remote.c's
 * fetch_objects): 2.44.1 and 2.45.1 check it, 2.44.0 and 2.45.0 don't. The May 2024 backports
 * to older lines (2.43.4 and others) check it too, but aren't accepted: the gate errs on the
 * side of refusing.
 */
export function honoursNoLazyFetch(v: GitVersion): boolean {
  if (atLeast(v, 2, 46)) return true;
  return v.major === 2 && (v.minor === 44 || v.minor === 45) && v.patch >= 1;
}

/**
 * Whether a repository is a partial clone, from `git config --get-regexp` lines: git treats a
 * remote as a promisor for `extensions.partialClone`, for `remote.<name>.promisor`, and for
 * `remote.<name>.partialclonefilter`. A `tree:0` clone sets only the last two.
 */
export function isPartialClone(config: string): boolean {
  for (const line of config.split("\n")) {
    const space = line.indexOf(" ");
    const key = (space < 0 ? line : line.slice(0, space)).toLowerCase();
    const value = space < 0 ? "" : line.slice(space + 1).trim();
    if (key === "extensions.partialclone" && value) return true;
    if (/^remote\..+\.partialclonefilter$/.test(key)) return true;
    // As git reads a boolean: no value is true, and so is any number but 0. Only a plain no isn't.
    if (/^remote\..+\.promisor$/.test(key) && !/^(false|no|off|0+)$/i.test(value)) return true;
  }
  return false;
}

/** A page: a markdown file, not under a dot folder below `dir`, not a repository file like a README. */
function isPage(rel: string): boolean {
  const segs = rel.split("/");
  const name = segs.at(-1)!;
  if (!PAGE.test(name) || segs.slice(0, -1).some((s) => s.startsWith("."))) return false;
  return !REPO_FILES.has(name.replace(PAGE, "").toUpperCase());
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
      commits.at(-1)!.entries.push({ ...entry, path: raw });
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

/**
 * Each page's date and the commit that gave it, walking from HEAD back to the root. A page
 * tracks a name, its path to start with:
 * - an entry that changes the name's content counts, and the newest committer date wins: on
 *   one line dates can still run backwards (a rebase, an import), so the walk doesn't stop at
 *   the first change;
 * - an `A` is the page's creation, and tracking stops, unless exactly one `D` and one `A` in
 *   the commit share its blob: a pure move, which dates nothing and moves tracking to the old
 *   name. Any other identical blob is ambiguous, and read as a creation;
 * - a `D`, and a mode change (the same blob both sides), date nothing.
 */
function datePages(pages: string[], commits: Commit[]): { date: string; sha: string }[] {
  const dated = pages.map(() => ({ date: "", sha: "" }));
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
      if (c.date > dated[i]!.date) dated[i] = { date: c.date, sha: c.sha };
    }
  }
  // On one first-parent line, the `A` or change that put each path there is in the walk.
  const missing = dated.findIndex((d) => !d.date);
  // Not a UserError, so the CLI doesn't escape it: escaped here, since a page's name could hold anything.
  if (missing >= 0) throw new Error(printable(`freshness: no commit dated ${asText(pages[missing]!)}, which can't happen on a first-parent line: please report it`));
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
  for (const line of asBytes(tree.stdout).split("\0")) {
    const m = /^(\d{6}) (\w+) [0-9a-f]+\t([\s\S]*)$/.exec(line);
    // Regular files only: no symbolic links (120000), no submodules (commit).
    if (m && m[2] === "blob" && (m[1] === "100644" || m[1] === "100755") && m[3]!.startsWith(prefix) && isPage(m[3]!.slice(prefix.length))) paths.push(m[3]!);
  }

  // --diff-merges=first-parent spells out what --first-parent implies from git 2.31, the oldest
  // accepted: each merge against its first parent. No test can tell it's there, by design.
  const log = gitBytesAt(
    repo,
    ["-c", "log.showSignature=false", "log", "-z", "--first-parent", "--diff-merges=first-parent", "--full-history", "--topo-order", "--root", "--no-renames", "--raw", "--no-abbrev", "--format=dw:%H %cs", commit, "--", ...PATHSPECS],
    NO_FETCH,
  );
  if (log.status !== 0) throw failed("the history", log);
  const dated = datePages(paths, parseLog(asBytes(log.stdout)));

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
  for (const p of pages) {
    const fm = frontmatterOf(realTop, p.path);
    if (!fm) continue;
    if (fm.last_verified !== undefined && fm.review_every !== undefined && fm.status !== "deprecated") {
      const sla = computeSla(fm.last_verified, fm.review_every, opts.now, 0);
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

  const files = pages
    .map((p) => ({ path: asText(p.path.slice(prefix.length)), changed: p.date }))
    .sort((a, b) => (a.changed !== b.changed ? (a.changed < b.changed ? -1 : 1) : a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return {
    repo,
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

/** The report as text, every line escaped for a terminal: names and subjects come from the repository. */
export function formatFreshness(run: Freshness, adoption: string[]): string {
  const r = run.report;
  const where = r.dir === "." ? `in ${basename(run.repo)}` : `under ${r.dir}`;
  if (r.pages === 0) return printable(`0 pages ${where}.`);
  const pct = Math.round((100 * r.unchanged) / r.pages);
  const out = [`${plural(r.pages, "page")} ${where}: ${r.unchanged} (${pct}%) unchanged by any commit in over ${periodText(r.older_than)} (last changed before ${r.cutoff}).`, ""];

  const shown = r.folders.slice(0, FOLDERS_SHOWN);
  const width = Math.max("folder".length, ...shown.map((f) => f.folder.length));
  out.push(`${"folder".padEnd(width)}  pages  unchanged  oldest      newest`);
  for (const f of shown) out.push(`${f.folder.padEnd(width)}  ${String(f.pages).padStart(5)}  ${String(f.unchanged).padStart(9)}  ${f.oldest}  ${f.newest}`);
  if (r.folders.length > shown.length) out.push(`… and ${plural(r.folders.length - shown.length, "more folder")} (--json lists them all)`);

  const oldest = r.files[0]!;
  out.push("", `Oldest: ${oldest.path}, unchanged since ${oldest.changed}.`);
  const { docsworth, tech_docs } = r.review_dates;
  if (docsworth) out.push(`Review dates (last_verified + review_every): ${plural(docsworth.pages, "page")} carry them; ${docsworth.past_due} past due.`);
  if (tech_docs)
    out.push(
      `Review dates (tech-docs' last_reviewed_on + review_in): ${plural(tech_docs.pages, "page")} carry them; ${tech_docs.past_due} past due` +
        (tech_docs.unread ? `, ${tech_docs.unread} with no review_in freshness reads.` : "."),
    );
  for (const b of r.bulk) out.push(`Bulk change: ${b.commit} (${b.date}, "${b.subject}") is the last change to ${b.pages} of these pages.`);
  if (r.bulk.length) out.push("A reformat or a bulk edit makes every page it touches look changed: git can't tell an edit from a rewrite.");
  out.push("Git dates changes, not reviews: an unchanged page may still be right. A page moved without edits keeps its date.");
  if (adoption.length) out.push("", ...adoption);
  return out.map(printable).join("\n");
}
