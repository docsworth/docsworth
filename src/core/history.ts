import { existsSync, realpathSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import type { Identity } from "./acl.js";
import { canSee } from "./acl.js";
import { AGENT_LINES, isAgentAddress } from "./agents.js";
import { type GitRunner, type GitVersion, honoursNoLazyFetch, isPartialClone, parseGitVersion } from "./git.js";
import { type InvalidPage, isPage, type Page, parsePage, type Repo } from "./repo.js";

// A page's history from git, for the web app: when each page last changed, a page's commits,
// and its text before and after one. Read-only, async (`docsworth serve` answers every tab from
// one process), with the flags GitRunner always passes.
//
// Commit subjects are never read: a subject can name a page the reader can't see ("Add the
// payments-secret runbook"), so history is a date, an author, a sha, and whether an agent wrote it.

const SHA = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;
const ZERO = /^0+$/;

export interface Checkout {
  /** The checkout's top, by git. */
  top: string;
  /** The served root's path from the top, with a trailing slash ("" at the top). */
  prefix: string;
  head: string;
}

export const NOT_A_CHECKOUT = "the served folder isn't a git checkout with commits";

/** Each runner's git version, asked once. */
const VERSIONS = new WeakMap<GitRunner, Promise<GitVersion | null>>();
function versionOfGit(git: GitRunner): Promise<GitVersion | null> {
  let v = VERSIONS.get(git);
  if (!v) VERSIONS.set(git, (v = git.run(".", ["--version"]).then((r) => (r.status === 0 ? parseGitVersion(r.stdout.toString("utf8")) : null))));
  return v;
}

/**
 * The git checkout `root` is in, and its HEAD, or why it isn't read: outside git or before the
 * first commit; a shallow clone, whose oldest commit would date every page it holds; or a partial
 * clone with a git that would fetch what it lacks (it ignores GIT_NO_LAZY_FETCH), as freshness
 * refuses them. `shallowToo`: a shallow one is read all the same, by a caller that dates nothing.
 */
async function inspect(git: GitRunner, root: string, shallowToo: boolean): Promise<Checkout | { why: string }> {
  const r = await git.run(root, ["rev-parse", "--show-toplevel", "--show-prefix", "--is-shallow-repository", "HEAD"]);
  if (r.status !== 0) return { why: NOT_A_CHECKOUT };
  const [top, prefix, shallow, head] = r.stdout.toString("utf8").split("\n");
  if (!top || !head || !SHA.test(head)) return { why: NOT_A_CHECKOUT };
  if (shallow === "true" && !shallowToo) return { why: "this is a shallow clone, whose oldest commit would date every page it holds" };
  // The hidden store is never a partial clone: its config can hold no remote or extension.
  if (git.store) return { top, prefix: prefix ?? "", head };
  const config = await git.run(root, ["config", "--get-regexp", "^(extensions\\.partialclone|remote\\..*\\.(promisor|partialclonefilter))$"]);
  // 1 is "no such key"; any other failure can't say it isn't a partial clone.
  if (config.status !== 0 && config.status !== 1) return { why: "git couldn't read this checkout's config" };
  if (isPartialClone(config.stdout.toString("utf8"))) {
    const v = await versionOfGit(git);
    if (!v || !honoursNoLazyFetch(v)) {
      const which = v ? `git ${v.major}.${v.minor}.${v.patch}` : "this git";
      return { why: `this is a partial clone, and ${which} can't be kept from fetching what it lacks (2.44.1, 2.45.1, and 2.46 or later can)` };
    }
  }
  return { top, prefix: prefix ?? "", head };
}

/**
 * The top of the repository git could find from `root`, by its real path, or null: a `.git` (a directory, or a worktree's file) in
 * it or a folder above. Git runs here with GIT_DIR and the ceiling variables taken out
 * (`gitEnv`), so this is the search it makes; asking it spawns a process, and the overview asks
 * on every visit. Found, git is asked; not found, it isn't a checkout.
 */
export function gitTop(root: string): string | null {
  // From the folder's real path, as git finds it: a folder reached through a link into a checkout is
  // in that checkout, though no `.git` is above the link's own path.
  let start = resolve(root);
  try {
    start = realpathSync(start);
  } catch {
    /* not there: the path as given */
  }
  for (let dir = start; ; dir = dirname(dir)) {
    if (existsSync(join(dir, ".git"))) return dir;
    if (dirname(dir) === dir) return null;
  }
}
export const gitAbove = (root: string): boolean => gitTop(root) !== null;

/** A knowledge folder's path from the top of the repository it's in, with a trailing slash: "" at the top, and outside git. */
export function knowledgePrefix(root: string): string {
  const top = gitTop(root);
  const path = top === null ? "" : relative(top, realpathSync(root)).split(sep).join("/");
  return path && `${path}/`;
}

/** The checkout `root` is in, or why it isn't read: `NOT_A_CHECKOUT` only where there's no checkout at all. */
export async function inspectKept(git: GitRunner, root: string, { shallowToo = false } = {}): Promise<Checkout | { why: string }> {
  // A runner that can't read history says why; the hidden store's has no `.git` above to find.
  if (git.why) return { why: git.why };
  return git.store || gitAbove(root) ? inspect(git, root, shallowToo) : { why: NOT_A_CHECKOUT };
}

/** The git checkout `root` is in, and its HEAD; null where it isn't read (`noHistory` says why). */
export async function checkoutOf(git: GitRunner, root: string): Promise<Checkout | null> {
  const at = await inspectKept(git, root);
  return "why" in at ? null : at;
}

/** Why there's no history for `root`: why `checkoutOf` gave null, or that git didn't read it. */
export async function noHistory(git: GitRunner, root: string): Promise<string> {
  const at = await inspectKept(git, root);
  return "why" in at ? at.why : "git couldn't read this checkout's history";
}

/** One walk per checkout, HEAD and knowledge root; a few kept, and a walk in flight shared. */
const DATES = new Map<string, Promise<Map<string, string> | null>>();
const DATES_KEPT = 8;

/**
 * When git last changed each file under `knowledgeRoot`, by its path from `root`: the
 * first-parent chain, a merge as one change. A moved page dates from the move. Stops once every
 * file git tracks there has its date. Null outside git.
 */
export async function pageDates(git: GitRunner, root: string, knowledgeRoot: string): Promise<Map<string, string> | null> {
  return (await datesOr(git, root, knowledgeRoot)).dates;
}

/** `pageDates`, with why there are none, from the one look at the checkout. */
export async function datesOr(git: GitRunner, root: string, knowledgeRoot: string): Promise<{ dates: Map<string, string>; why: null } | { dates: null; why: string }> {
  const at = await inspectKept(git, root);
  if ("why" in at) return { dates: null, why: at.why };
  const dates = await walkFor(git, root, at, knowledgeRoot);
  return dates ? { dates, why: null } : { dates: null, why: "git couldn't read this checkout's history" };
}

async function walkFor(git: GitRunner, root: string, at: Checkout, knowledgeRoot: string): Promise<Map<string, string> | null> {
  const key = `${root}\0${at.head}\0${knowledgeRoot}`;
  let walk = DATES.get(key);
  if (!walk) {
    const started = walkDates(git, root, at.head, knowledgeRoot);
    // A walk git didn't finish isn't kept: the next call walks again.
    walk = started.then((dates) => {
      if (dates) return dates;
      if (DATES.get(key) === walk) DATES.delete(key);
      return null;
    });
    DATES.set(key, walk);
    walk.catch(() => DATES.delete(key));
    while (DATES.size > DATES_KEPT) DATES.delete(DATES.keys().next().value!);
  }
  return walk;
}

/** The walk, or null where git didn't finish it (a status other than 0, not the stop asked for). */
async function walkDates(git: GitRunner, root: string, head: string, knowledgeRoot: string): Promise<Map<string, string> | null> {
  // The files the head holds. The hidden store has no index to list them: they're its head's tree,
  // which a snapshot just before the read made the disk's.
  const tracked = await git.run(root, git.store ? ["ls-tree", "-r", "-z", "--name-only", head, "--", knowledgeRoot] : ["ls-files", "-z", "--", knowledgeRoot]);
  if (tracked.status !== 0) return null;
  const want = new Set(tracked.stdout.toString("utf8").split("\0").filter(Boolean));
  const dates = new Map<string, string>();
  let left = want.size;
  if (left === 0) return dates;
  let date = "";
  let done = false;
  // NUL-separated: git C-quotes a name holding a quote, a backslash or a control character on a
  // line, quotePath or not, and that name wouldn't match the one `ls-files -z` gave.
  // Each commit is `\x01<date>`, then its names, the first after a line end.
  const status = await git.lines(
    root,
    ["log", "-z", "--first-parent", "--diff-merges=first-parent", "--no-renames", "--relative", "--name-only", "--format=%x01%cs", head, "--", knowledgeRoot],
    (record) => {
      if (record.startsWith("\x01")) {
        date = record.slice(1);
        return true;
      }
      const name = record.startsWith("\n") ? record.slice(1) : record;
      if (!name || dates.has(name)) return true;
      dates.set(name, date);
      if (want.has(name) && --left === 0) done = true;
      return !done;
    },
    "\0",
  );
  return status === 0 || (status === null && done) ? dates : null;
}

/** The day of the commit that added a page, and how many commits back it is: the greater came first, whatever their dates say. */
export interface Added {
  day: string;
  back: number;
}

/**
 * When each of `paths` (from `root`) came into the history, by the path it has now, a move followed back to where it
 * was: along the first-parent chain, a merge as one change. One not committed is left out. Or why that can't be told.
 */
export async function addedIn(git: GitRunner, root: string, knowledgeRoot: string, paths: readonly string[]): Promise<Map<string, Added> | { why: string }> {
  const at = await inspectKept(git, root);
  if ("why" in at) return at;
  const added = new Map<string, Added>();
  /** Each page by what it was called at the commit being read. */
  const named = new Map(paths.map((p) => [p, p]));
  let [back, day] = [0, ""];
  // NUL-separated, as in `walkDates`: `\x01<date>`, then for each file its status, after a line end for the first, and its name, or two where it moved.
  let status = "";
  let from: string | null = null;
  const code = await git.lines(
    root,
    ["log", "-z", "--first-parent", "--diff-merges=first-parent", "--find-renames", "--diff-filter=ADR", "--relative", "--name-status", "--format=%x01%cs", at.head, "--", knowledgeRoot],
    (record) => {
      if (record.startsWith("\x01")) {
        back++;
        day = record.slice(1);
        return named.size > 0;
      }
      const field = record.replace(/^\n/, "");
      if (!status) status = field;
      else if (status.startsWith("R") && from === null) from = field;
      else {
        const page = named.get(field);
        named.delete(field);
        // A page whose name was given up here, and that nothing gave it since, isn't committed: what had the name before was another.
        if (from !== null) named.delete(from);
        if (page !== undefined && from !== null) named.set(from, page);
        else if (page !== undefined && status === "A") added.set(page, { day, back });
        [status, from] = ["", null];
      }
      return true;
    },
    "\0",
  );
  return code === 0 || (code === null && named.size === 0) ? added : { why: "git couldn't read this checkout's history" };
}

export interface FileCommit {
  sha: string;
  author: string;
  /** The author's address: to tell one person's commits from another's here, never answered. */
  email: string;
  date: string;
  /** It joined two branches, so its author is who merged them, not who wrote the change. */
  merge: boolean;
  /** It has no parent: the history starts here. */
  root: boolean;
  /** The logins its `Co-authored-by` trailers credit by GitHub's noreply address, as a team server's do. */
  credits: string[];
  /** Its author, or a line of its message, says that an agent wrote it. Absent where nothing does, which isn't a no. */
  agent?: true;
  /** The file's blob before and after the commit; null where it wasn't there. */
  before: string | null;
  after: string | null;
}

/** The login in the address `coAuthor` (team/writes.ts) credits a person by: nothing else of a commit's message is read. */
const CREDIT = /<\d+\+([A-Za-z0-9][A-Za-z0-9_-]{0,99})@users\.noreply\.github\.com>$/;

/**
 * The commits that changed `path` (from `root`), newest first: at most `limit`, of `range` (a commit's
 * history, HEAD's unless given, or a range). The first-parent chain, a merge as one change; or, with
 * `writers`, every commit on whichever branch it was written, a merge among them only where what it
 * left is neither side's.
 */
export async function fileLog(git: GitRunner, root: string, path: string, limit: number, { range = "HEAD", writers = false } = {}): Promise<FileCommit[] | null> {
  const r = await git.run(root, [
    "log",
    ...(writers ? ["--diff-merges=combined"] : ["--first-parent", "--diff-merges=first-parent"]),
    "--no-renames",
    "--relative",
    "--raw",
    "--no-abbrev",
    `-n${limit}`,
    "--format=%x01%H%x00%P%x00%an%x00%ae%x00%cs%x00%(trailers:key=Co-authored-by,valueonly,unfold,separator=%x02)",
    range,
    "--",
    path,
  ]);
  if (r.status !== 0) return null;
  const out: FileCommit[] = [];
  for (const line of r.stdout.toString("utf8").split("\n")) {
    if (line.startsWith("\x01")) {
      const [sha, parents, author, email, date, trailers] = line.slice(1).split("\0");
      if (!sha || !SHA.test(sha)) continue;
      const credits = (trailers ?? "").split("\x02").flatMap((t) => CREDIT.exec(t.trim())?.[1] ?? []);
      out.push({ sha, author: author ?? "", email: email ?? "", date: date ?? "", merge: Boolean(parents?.includes(" ")), root: !parents, credits, before: null, after: null });
    } else if (line.startsWith(":") && out.length) {
      // `:<mode> <mode> <old> <new> <status>\t<path>`, a combined merge's with a colon, a mode and an
      // old blob for each parent. The pathspec names one file, so one line.
      const parents = /^:+/.exec(line)![0].length;
      const parts = line.slice(parents).split("\t")[0]!.split(" ");
      const [old, now] = [parts[parents + 1], parts[2 * parents + 1]];
      const c = out[out.length - 1]!;
      c.before = old && !ZERO.test(old) ? old : null;
      c.after = now && !ZERO.test(now) ? now : null;
    }
  }
  const said = out.length ? await saidAgent(git, root, out.map((c) => c.sha)) : null;
  for (const c of out) if (isAgentAddress(c.email) || said?.has(c.sha)) c.agent = true;
  return out;
}

/** Which of `shas` say in their message that an agent wrote them. git looks for the lines and answers with ids, so no message is read here. */
async function saidAgent(git: GitRunner, root: string, shas: readonly string[]): Promise<Set<string>> {
  const r = await git.run(root, ["rev-list", "--no-walk", "--extended-regexp", "--regexp-ignore-case", ...AGENT_LINES.map((line) => `--grep=${line}`), "--stdin"], { input: Buffer.from(shas.map((sha) => `${sha}\n`).join("")) });
  return new Set(r.stdout.toString("utf8").split("\n"));
}

/**
 * The blobs of the pages commit `sha` took away or changed under `dir`, as they were at its first
 * parent: a page moved here went from its old path in the same commit, which another page may have
 * taken. Null when git can't say.
 */
export async function replacedIn(git: GitRunner, root: string, sha: string, dir: string): Promise<string[] | null> {
  const r = await git.run(root, ["diff-tree", "-r", "-z", "--raw", "--no-abbrev", "--no-renames", "--diff-filter=DMT", `${sha}^1`, sha, "--", dir]);
  if (r.status !== 0) return null;
  // `:<mode> <mode> <old> <new> <status>`, then the path, each ended by a NUL.
  const fields = r.stdout.toString("utf8").split("\0");
  return fields.flatMap((f, i) => (f.startsWith(":") && fields[i + 1]?.endsWith(".md") ? [f.split(" ")[2]!] : []));
}

/** Blobs by id, as text; one over `max` bytes, or missing, is left out. */
export async function readBlobs(git: GitRunner, root: string, ids: string[], max: number, decode = (bytes: Buffer) => bytes.toString("utf8")): Promise<Map<string, string>> {
  const unique = [...new Set(ids.filter((id) => SHA.test(id)))];
  const texts = new Map<string, string>();
  if (!unique.length) return texts;
  const check = await git.run(root, ["cat-file", "--batch-check"], { input: Buffer.from(unique.map((id) => `${id}\n`).join("")) });
  if (check.status !== 0) return texts;
  const small = check.stdout
    .toString("latin1")
    .split("\n")
    .map((l) => /^([0-9a-f]+) blob (\d+)$/.exec(l))
    .filter((m): m is RegExpExecArray => Boolean(m) && Number(m![2]) <= max)
    .map((m) => m[1]!);
  if (!small.length) return texts;
  const cat = await git.run(root, ["cat-file", "--batch"], { input: Buffer.from(small.map((id) => `${id}\n`).join("")) });
  if (cat.status !== 0) return texts;
  let at = 0;
  for (const id of small) {
    const eol = cat.stdout.indexOf(10, at);
    if (eol < 0) break;
    const header = /^([0-9a-f]+) blob (\d+)$/.exec(cat.stdout.subarray(at, eol).toString("latin1"));
    if (!header || header[1] !== id) break;
    const size = Number(header[2]);
    texts.set(id, decode(cat.stdout.subarray(eol + 1, eol + 1 + size)));
    at = eol + 1 + size + 1;
  }
  return texts;
}

/** Every blob under `dir` at `treeish`, by its path from `root`; null when git can't list it. */
export async function listTree(git: GitRunner, root: string, treeish: string, dir: string): Promise<Map<string, string> | null> {
  const r = await git.run(root, ["ls-tree", "-r", "-z", treeish, "--", dir]);
  if (r.status !== 0) return null;
  const out = new Map<string, string>();
  for (const entry of r.stdout.toString("utf8").split("\0")) {
    const m = /^\d{6} blob ([0-9a-f]+)\t([\s\S]+)$/.exec(entry);
    if (m) out.set(m[2]!, m[1]!);
  }
  return out;
}

/**
 * Paths under `dir` (from `root`) where the working tree differs from commit `base`, a file git
 * doesn't track as well where it was in `base` (it reads as removed). Against one named commit, so
 * a commit made meanwhile can't move what it's compared with. Null when git can't say.
 */
export async function changedPaths(git: GitRunner, root: string, base: string, dir: string): Promise<Set<string> | null> {
  // The hidden store has no index for `git diff` to read the working tree through. The disk is
  // read itself, never trusting that a snapshot happened: a page changed since the last one is
  // what an overlay must know about. Any failure is null, which withholds.
  if (git.store) {
    const [now, then] = await Promise.all([git.store.disk(dir), listTree(git, root, base, dir)]);
    if (!now || !then) return null;
    return new Set([...now.keys(), ...then.keys()].filter((p) => now.get(p) !== then.get(p)));
  }
  const diff = await git.run(root, ["diff", "--name-only", "-z", "--no-renames", "--relative", base, "--", dir]);
  if (diff.status !== 0) return null;
  return new Set(diff.stdout.toString("utf8").split("\0").filter(Boolean));
}

/**
 * Today's repo, with every page path that held, at some commit, a version `who` mustn't be shown
 * added as a page that didn't load, which redaction treats as hidden (`pageNames`): so a link to
 * it reads `[restricted page]` whatever holds that path now; a version shown takes its path's
 * place (a stand-in where no page is now). `then` is each path that differs
 * between that commit and today, with its version then (absent where it wasn't there). A
 * version is shown only if `who` could see it then, and can see both today's page at that path
 * and today's page with its id, where they exist.
 */
export function overlayAt(repo: Repo, who: Identity, then: ReadonlyMap<string, Page | InvalidPage | null>): { repo: Repo; kept: Page[] } {
  const hidden: InvalidPage[] = [];
  const kept = new Map<string, Page>();
  // A page that doesn't load now counts as hidden, at its path and under its id: its ACL can't be read.
  const invalidAt = new Set(repo.invalid.map((i) => i.path));
  const invalidIds = new Set(repo.invalid.flatMap((i) => (i.id === undefined ? [] : [i.id])));
  for (const [path, version] of then) {
    if (!version) continue;
    const now = repo.byPath.get(path);
    const sameId = isPage(version) ? repo.byId.get(version.id) : undefined;
    const shown =
      isPage(version) &&
      canSee(version, who) &&
      (!now || canSee(now, who)) &&
      (!sameId || canSee(sameId, who)) &&
      !invalidAt.has(path) &&
      !invalidIds.has(version.id);
    if (shown) kept.set(path, version);
    // With its id and slug, so the routes a docs site gave it then are hidden too.
    else hidden.push({ path, id: version.id, ...(version.slug === undefined ? {} : { slug: version.slug }), issues: [{ field: "(history)", message: "not shown at that commit" }] });
  }
  // A version shown takes its path's place, as it was then: its slug gives the routes a relative
  // link in it, or to it, resolved by. Where no page is now (it moved, say) it stands in, so a link
  // to it reads as a link to a page the reader may see, not one naming nothing. Either way the
  // reader can see it both then and now, so no audience changes.
  const pages = kept.size ? [...repo.pages.map((p) => kept.get(p.path) ?? p), ...[...kept.values()].filter((v) => !repo.byPath.has(v.path))] : repo.pages;
  return { repo: { ...repo, pages, invalid: [...repo.invalid, ...hidden] }, kept: [...kept.values()] };
}

/** `parsePage` for a blob that may not be a page at all. */
export function versionOf(path: string, text: string | undefined): Page | InvalidPage | null {
  return text === undefined ? null : parsePage(path, text);
}
