import { createHash } from "node:crypto";
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { isAbsolute, join, posix, relative, resolve, sep } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { Node } from "commonmark";
import { Parser } from "./commonmark.js";
import { Document, isMap, isSeq, parse as parseYaml, parseDocument, stringify } from "yaml";
import { type Codeowners, describeOwnershipProblem, loadCodeowners, matchRule, parseCodeowners, resolveTeamOwner } from "./codeowners.js";
import { CONFIG_PATH, type Config, loadConfig, parseConfig } from "./config.js";
import { DURATION_RE, formatDate, utcToday } from "./duration.js";
import { holdsSite, siteBuilding } from "./docs-site.js";
import { applyEdits, type Edit } from "./edits.js";
import { UserError } from "./errors.js";
import { honoursNoLazyFetch, isPartialClone, parseGitVersion } from "./freshness.js";
import { defaultBranch, gitAt, gitBytesAt } from "./git.js";
import { frontmatterSpan, sourcesLines, splitFrontmatter, yamlScalar } from "./frontmatter.js";
import { EXTERNAL, isAttachment, isCategoryIndex, type LinkSpan, linkFault, linkPath, linkSpans, pageLinks, readDestination, routePages, servedFrom, shownPath, siteRoute, unprefixed } from "./links.js";

export { unprefixed };
import { ID_RE, OPTIONAL_FIELDS, type PageType, parseSources, REQUIRED_FIELDS, SLUG_RE, SOURCE_REPO_RE, type Source as SourceEntry, validateFrontmatter } from "./schema.js";
import { githubHost } from "./url.js";

// `docsworth adopt`: give existing markdown docs the frontmatter Docsworth needs, and turn
// their route links into links to page files, in the working tree only. A page's id is its
// own, else its file name, so a Docusaurus site's URLs don't move; where no URL comes from it,
// its folders tell it from other pages of that name. Pages are drafts until a team verifies
// them. A page adopt can't settle is left byte for byte, and reported.

export class AdoptError extends UserError {}

export interface AdoptOptions {
  now: Date;
  /** The owning team where CODEOWNERS doesn't name exactly one. */
  team?: string;
  /** `review_every` for pages without one (default 90d). */
  reviewEvery?: string;
  /** Report, and write nothing. */
  dryRun?: boolean;
  /** Git repos the pages were copied from (`--dates-from`): a page adopt dates gets the newest commit there with its content. */
  datesFrom?: string[];
  /** With `datesFrom`: name each copied page's file in `sources` (default true; `--no-sources` is false). */
  sources?: boolean;
}

export interface AdoptResult {
  dryRun: boolean;
  /** Pages adopt changed (or would, on a dry run). */
  adopted: string[];
  /** The adopted pages given an id that isn't their file name, where nothing depends on it: none on a Docusaurus site. */
  madeIds: { path: string; id: string }[];
  /** Pages it had nothing to change on. */
  unchanged: string[];
  /** Pages, and symbolic links, it left as they are, and why. */
  left: { path: string; reason: string }[];
  /** What the team still has to do: a CODEOWNERS line, say. */
  hints: string[];
  /** Route links rewritten to relative `.md` links (R2). */
  linksRewritten: number;
  /** Links lint fails that adopt couldn't rewrite, as written, and why. */
  linksLeft: { path: string; link: string; why: string }[];
  /** With `--dates-from` only: how many adopted pages each repo dated (every source listed, then this repo's own history if it dated any). */
  datedFrom?: { repo: string; pages: number }[];
  /** With `--dates-from` only: adopted pages no commit had the content of, dated today. */
  datedToday?: string[];
  /**
   * With `--dates-from`, unless sources are off: each repo as GitHub names it, with its default
   * branch, or why it names none; the adopted pages adopt pinned to it, and those copied from it.
   */
  sourcesFrom?: { repo: string; github: string | null; branch: string | null; pinned: number; matched: number; why: string | null }[];
  /** With `--dates-from`, unless sources are off: adopted pages copied from a repo adopt can name, that got no `sources`, and why. */
  unpinned?: { path: string; reason: string }[];
  /** Keys added to the config's `frontmatter.extra_fields`: the adopted pages' unknown keys (R3). */
  extraFields: string[];
}

/** The repo, its config and its knowledge root, by real path, each checked to be inside the repo (R9). */
export interface RepoPaths {
  repo: string;
  config: Config;
  configPath: string;
  knowledge: string;
}

/** Whether `child` is `parent` or under it, by path components (so `/repo-other` isn't under `/repo`). */
export function within(parent: string, child: string): boolean {
  const rel = relative(parent, child);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

/** R9's checks, before any page is read: the config and the knowledge root are inside the repo. */
export function repoPaths(root: string, Err: new (m: string) => Error = AdoptError, verb = "adopt"): RepoPaths {
  let repo: string;
  try {
    repo = realpathSync(root);
  } catch {
    throw new Err(`no directory at ${root}`);
  }
  const configAbs = join(repo, CONFIG_PATH);
  const configPath = existsSync(configAbs) ? realpathSync(configAbs) : configAbs;
  if (!within(repo, configPath)) throw new Err(`${CONFIG_PATH} leads outside the repo (to ${configPath}); ${verb} writes only inside it`);
  const config = loadConfig(repo);
  const knowledgeAbs = join(repo, config.knowledge_root);
  const knowledge = existsSync(knowledgeAbs) ? realpathSync(knowledgeAbs) : knowledgeAbs;
  if (!within(repo, knowledge)) throw new Err(`knowledge_root \`${config.knowledge_root}\` is outside the repo; ${verb} writes only inside it`);
  if (!existsSync(knowledge) || !statSync(knowledge).isDirectory())
    throw new Err(`no knowledge root at ${config.knowledge_root} (knowledge_root in ${CONFIG_PATH})`);
  // The loader names pages by the path it was given, CODEOWNERS and git by the real one: a
  // link between them would give one page two names.
  if (knowledge !== resolve(repo, config.knowledge_root))
    throw new Err(`knowledge_root \`${config.knowledge_root}\` is a symbolic link, or under one (to ${knowledge}); set knowledge_root to the directory itself`);
  // A config linked to a file in the knowledge root would be walked, and written, as a page.
  if (within(knowledge, configPath)) throw new Err(`${CONFIG_PATH} is a file in the knowledge root (${configPath}), which ${verb} would read as a page; keep it outside`);
  return { repo, config, configPath, knowledge };
}

/**
 * Why a file with other hard links is left, or null: the other path could be anywhere,
 * outside the repo too, and a write here would change the file there (R9).
 */
export function hardLinked(abs: string, verb: string): string | null {
  const n = lstatSync(abs).nlink;
  return n > 1 ? `it has ${n} hard links: ${verb} writes no file another path shares` : null;
}

/** Why a symbolic link in the knowledge root is left. */
export const symlinkReason = (verb: string) => `a symbolic link: Docsworth reads no page through one, and ${verb} writes none`;

/**
 * The knowledge root's pages, as the loader finds them (directories starting with a dot
 * skipped), by real path. It follows no symbolic link: the loader reads none, and a link is
 * the one way a walk could leave the root (R9). A link that names a page or a directory is
 * reported.
 */
export function walk(dir: string, out: { files: string[]; symlinks: string[] }) {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const abs = join(dir, e.name);
    if (e.isSymbolicLink()) {
      let isDir = false;
      try {
        isDir = statSync(abs).isDirectory();
      } catch {
        /* a dangling link names nothing */
      }
      if (isDir || e.name.endsWith(".md")) out.symlinks.push(abs);
    } else if (e.isDirectory()) {
      if (!e.name.startsWith(".")) walk(abs, out);
    } else if (e.isFile() && e.name.endsWith(".md")) {
      out.files.push(abs);
    }
  }
}

const TYPE_DIRS = new Map<string, PageType>([
  ["runbooks", "runbook"],
  ["decisions", "adr"],
  ["adr", "adr"],
  ["services", "service"],
  ["policies", "policy"],
]);

/** A page's type from its closest directory that names one, the knowledge root last, else `guide`. */
export function typeFor(dirs: string[]): PageType {
  for (const d of [...dirs].reverse()) {
    const t = TYPE_DIRS.get(d.toLowerCase());
    if (t) return t;
  }
  return "guide";
}

/** A heading's text and code, its line breaks as spaces (a setext heading can run over lines). */
function headingText(node: Node): string {
  let out = "";
  const walker = node.walker();
  for (let e = walker.next(); e; e = walker.next()) {
    if (!e.entering) continue;
    if (e.node.type === "text" || e.node.type === "code") out += e.node.literal ?? "";
    else if (e.node.type === "softbreak" || e.node.type === "linebreak") out += " ";
  }
  return out;
}

/** The text of the first level-one heading (ATX or setext) outside code, as CommonMark reads it. */
export function firstHeading(body: string): string | null {
  const walker = new Parser().parse(body).walker();
  for (let e = walker.next(); e; e = walker.next()) {
    if (e.entering && e.node.type === "heading" && e.node.level === 1) {
      const text = headingText(e.node).replace(/\s+/g, " ").trim();
      if (text) return text;
    }
  }
  return null;
}

/** On every git call: a missing object is an error, never a fetch (git 2.44.1, 2.45.1, 2.46+). */
const NO_FETCH = { GIT_NO_LAZY_FETCH: "1" };

/**
 * Why adopt won't read `repo`'s history, or null: a partial clone whose git would fetch what
 * it lacks (and run a transport to do it), as freshness refuses one. Asks only git's version
 * and the repo's config: no object is read before this says yes.
 */
function wontRead(repo: string): string | null {
  const config = gitAt(repo, ["config", "--get-regexp", "^(extensions\\.partialclone|remote\\..*\\.(promisor|partialclonefilter))$"], NO_FETCH);
  if (!isPartialClone(config.stdout)) return null;
  const v = parseGitVersion(gitAt(repo, ["--version"], NO_FETCH).stdout);
  if (v && honoursNoLazyFetch(v)) return null;
  return `is in a partial clone, and git ${v ? `${v.major}.${v.minor}.${v.patch}` : "(its version unread)"} can't be kept from fetching what it lacks (2.44.1, 2.45.1, and 2.46 or later can): upgrade git, or use a full clone`;
}

/**
 * Each file's last commit date (author, YYYY-MM-DD), by repo-relative path; empty outside git, or
 * where git would fetch. `why`: the log git refused, so no page is dated from it.
 */
function lastCommitDates(repo: string, knowledgeRel: string): { dates: Map<string, string>; why: string | null } {
  const out = new Map<string, string>();
  if (wontRead(repo)) return { dates: out, why: null };
  // --literal-pathspecs: the root is a path, whatever it's called (`:(attr:x)kb` is pathspec magic).
  // Signatures off: log.showSignature would have git run the repository's gpg.program. No renames:
  // their similarity reads blobs a blob-filtered clone never fetched (a rename still lists the new
  // path, in the same commit). No log.follow, which one pathspec would turn on.
  const r = gitAt(
    repo,
    ["-c", "log.showSignature=false", "-c", "log.follow=false", "--literal-pathspecs", "log", "--no-renames", "--format=%x00dwdate:%as", "--name-only", "-z", "--relative", "--", knowledgeRel],
    NO_FETCH,
  );
  // Outside a repository, or in one with no commits yet, there's no history: nothing to say.
  if (r.error || r.status !== 0 || typeof r.stdout !== "string") {
    if (gitAt(repo, ["rev-parse", "--verify", "--quiet", "HEAD"], NO_FETCH).status !== 0) return { dates: out, why: null };
    return { dates: out, why: r.error ? `couldn't read it (${r.error.message})` : `git says \`${(r.stderr ?? "").trim().split("\n").at(-1)}\`` };
  }
  let date = "";
  for (const token of r.stdout.split("\0")) {
    if (token.startsWith("dwdate:")) date = token.slice("dwdate:".length);
    else if (token) {
      const path = token.replace(/^\n/, "");
      if (!out.has(path)) out.set(path, date);
    }
  }
  return { dates: out, why: null };
}

// `--dates-from`: copied pages dated by content, from other repos' history.

/** Each markdown blob a repo's HEAD history introduced, by object id, to the greatest author date among the commits that did. */
export interface ContentIndex {
  repo: string;
  format: "sha1" | "sha256";
  dates: Map<string, string>;
}

/** One `--raw` entry of a markdown file, with its commit; the path as git wrote it, one latin1 character per byte. */
interface BlobEntry {
  commit: string;
  date: string;
  beforeMode: string;
  afterMode: string;
  before: string;
  after: string;
  path: string;
}

/**
 * `rev`'s history of the repo's markdown files, as entries. --root: log.showRoot=false would
 * hide the first commit's files. --full-history: with a pathspec, git otherwise drops a merged
 * branch's commits when the merge's tree equals one parent's. Merges aren't diffed, as `log`
 * has them by default.
 */
function blobLog(repo: string, rev: string, extra: string[] = []): BlobEntry[] | { error: string } {
  const log = gitBytesAt(
    repo,
    ["-c", "log.showSignature=false", "log", "-z", "--root", "--full-history", "--no-renames", "--raw", "--no-abbrev", "--format=dw:%H %as", ...extra, rev, "--", ":(glob)**/*.md", ":(glob)**/*.mdx"],
    NO_FETCH,
  );
  if (log.error || log.status !== 0) return { error: log.error?.message ?? log.stderr.toString("utf8").trim().split("\n")[0]! };
  const out: BlobEntry[] = [];
  let commit = "";
  let date = "";
  let entry: Omit<BlobEntry, "path"> | null = null;
  for (const raw of log.stdout.toString("latin1").split("\0")) {
    if (entry) {
      out.push({ ...entry, path: raw }); // a path as it is: a name can start with a line break
      entry = null;
      continue;
    }
    const token = raw.replace(/^\n/, "");
    const header = /^dw:([0-9a-f]+) (\S*)$/.exec(token);
    if (header) {
      [, commit, date] = header as unknown as [string, string, string];
      continue;
    }
    const m = /^:(\d{6}) (\d{6}) ([0-9a-f]+) ([0-9a-f]+) [A-Z]\d*$/.exec(token);
    if (m) entry = { commit, date, beforeMode: m[1]!, afterMode: m[2]!, before: m[3]!, after: m[4]! };
  }
  return out;
}

/** A repo's top level, object format and content index; why not, when `dir` isn't in a git repo with commits adopt may read. */
function contentIndex(dir: string): ContentIndex | { refused: string } {
  const top = gitAt(dir, ["rev-parse", "--show-toplevel"], NO_FETCH);
  if (top.status !== 0 || !top.stdout.trim()) return { refused: "isn't a git repository" };
  const repo = realpathSync(top.stdout.trim());
  const wont = wontRead(repo);
  if (wont) return { refused: wont };
  if (gitAt(repo, ["rev-parse", "--verify", "--quiet", "HEAD"], NO_FETCH).status !== 0) return { refused: "has no commits to date pages from" };
  const format = gitAt(repo, ["rev-parse", "--show-object-format"], NO_FETCH).stdout.trim();
  if (format !== "sha1" && format !== "sha256") return { refused: `uses an object format adopt doesn't read (\`${format}\`)` };
  const log = blobLog(repo, "HEAD");
  if ("error" in log) return { refused: `has a history adopt couldn't read (${log.error})` };
  const dates = new Map<string, string>();
  for (const e of log) {
    // The same blob on both sides is a mode change (chmod), not new content.
    if (e.before === e.after) continue;
    // A maximum, not the first seen: rebases and backdated commits put author dates out of walk order.
    if (!/^0+$/.test(e.after) && e.date > (dates.get(e.after) ?? "")) dates.set(e.after, e.date);
  }
  return { repo, format, dates };
}

/** A file's git blob ids in `format`: of its bytes, and of them with CRLF as LF, as git stores text under `eol`/`autocrlf`. */
function blobIds(bytes: Buffer, format: ContentIndex["format"]): string[] {
  const id = (b: Buffer) => createHash(format).update(`blob ${b.length}\0`).update(b).digest("hex");
  if (!bytes.includes(13)) return [id(bytes)];
  return [id(bytes), id(Buffer.from(bytes.toString("latin1").replace(/\r\n/g, "\n"), "latin1"))];
}

/** The newest date any of the page's blob ids has in `index`, or "". */
function newestIn(index: ContentIndex, bytes: Buffer): string {
  let best = "";
  for (const id of blobIds(bytes, index.format)) {
    const d = index.dates.get(id);
    if (d && d > best) best = d;
  }
  return best;
}

// `--dates-from`'s sources: the file each copied page came from, named as `stale` reads it on
// GitHub (docs/format-spec.md, "Sources"). Offline: a repo is named by its remote's URL, and
// pinned only to commits its remote-tracking default branch holds, which were fetched from
// GitHub, so GitHub should have them (a pin it lacks, `stale` reports as unchecked).

export { githubHost };

/**
 * A remote URL's repository as GitHub names it (`owner/name`), or why it names none. Forms:
 * `https://`, `ssh://`, `git://` and scp-like (`git@host:owner/name`). The host must be `host`,
 * or an SSH alias (`~/.ssh/config`'s `Host`: a name without a dot), which only ssh reads. A
 * reason names the host only, never the URL, which can hold a token.
 */
export function githubName(url: string, host: string): { slug: string } | { why: string } {
  const local = { why: "is a path on this machine, not a repository on GitHub" };
  const notRepo = { why: "doesn't name a repository as owner/name" };
  let at: string;
  let path: string;
  let ssh: boolean;
  const scheme = /^([a-z][a-z0-9+.-]*):\/\//i.exec(url);
  if (scheme) {
    const s = scheme[1]!.toLowerCase();
    let u: URL;
    try {
      u = new URL(url);
    } catch {
      return notRepo;
    }
    if (!u.hostname) return local; // file:///x, and file://localhost/x, which URL reads without a host
    [at, path, ssh] = [u.hostname.toLowerCase(), u.pathname, s === "ssh" || s === "git+ssh" || s === "ssh+git"];
  } else {
    // scp-like, as git reads it: a colon before any slash.
    const m = /^(?:[^@/]+@)?([^/:]+):(.*)$/.exec(url);
    if (!m) return local;
    [at, path, ssh] = [m[1]!.toLowerCase(), `/${m[2]!}`, true];
  }
  // An alias is a name: not localhost, and not an IPv6 literal (`[::1]`), which has no dot either.
  if (at !== host.toLowerCase() && !(ssh && !at.includes(".") && at !== "localhost" && !at.startsWith("["))) return { why: `is on ${at}, not on ${host}` };
  const slug = path.replace(/^\//, "").replace(/\/+$/, "").replace(/\.git$/, "");
  return SOURCE_REPO_RE.test(slug) ? { slug } : notRepo;
}

/** A --dates-from repo adopt can name a page's file in: its GitHub name, and the history of its default branch, frozen at one commit. */
interface Named {
  github: string;
  remote: string;
  branch: string;
  tip: string;
  /** Each blob a regular file took on that branch, by id: where and in which commit, newest first. */
  intros: Map<string, { path: string; commit: string; seq: number }[]>;
  /** The tip's regular markdown files, by blob id. */
  current: Map<string, string[]>;
}

const REGULAR = (mode: string) => mode === "100644" || mode === "100755";
const PAGE_FILE = /\.mdx?$/;

/** `index`'s repo as a source: its remote, GitHub name and default branch, read; or why adopt names no file in it. */
function nameSource(index: ContentIndex, config: Config, knowledgeTop: string | null): Named | { why: string } {
  const repo = index.repo;
  if (repo === knowledgeTop) return { why: "is the knowledge repository itself" };
  const remotes = gitAt(repo, ["remote"], NO_FETCH).stdout.split("\n").filter(Boolean);
  if (!remotes.length) return { why: "has no remote to name it on GitHub" };
  const remote = remotes.includes("origin") ? "origin" : remotes.length === 1 ? remotes[0]! : null;
  if (!remote) return { why: "has several remotes and none named origin" };
  // The URL as configured: `remote get-url` would apply insteadOf, which can turn github.com into
  // an alias. The first, which fetch uses: a remote can list more (to push to several).
  const url = gitAt(repo, ["config", "--get-all", `remote.${remote}.url`], NO_FETCH).stdout.split("\n")[0]!.trim();
  if (!url) return { why: `its remote \`${remote}\` has no URL` };
  const name = githubName(url, githubHost(config));
  if ("why" in name) return { why: `its remote \`${remote}\` ${name.why}` };
  if (config.github.repo && name.slug.toLowerCase() === config.github.repo.toLowerCase()) return { why: `its remote \`${remote}\` is the knowledge repository itself (github.repo)` };

  // Frozen: the walk and the tip's tree read this one commit, whatever the ref does meanwhile.
  const main = defaultBranch(repo, remote);
  if ("why" in main) return main;
  const { branch, tip } = main;

  // --topo-order: each commit before its parents, so the first introduction seen is the newest.
  const log = blobLog(repo, tip, ["--topo-order"]);
  if ("error" in log) return { why: `has a history adopt couldn't read (${log.error})` };
  const intros = new Map<string, { path: string; commit: string; seq: number }[]>();
  log.forEach((e, seq) => {
    // A regular file taking a blob: not a deletion, a symbolic link, or a mode change alone.
    if (!REGULAR(e.afterMode) || /^0+$/.test(e.after) || (e.before === e.after && REGULAR(e.beforeMode))) return;
    const list = intros.get(e.after) ?? [];
    list.push({ path: e.path, commit: e.commit, seq });
    intros.set(e.after, list);
  });
  const ls = gitBytesAt(repo, ["ls-tree", "-r", "-z", tip], NO_FETCH);
  if (ls.error || ls.status !== 0) return { why: `has a tree adopt couldn't read (${ls.error?.message ?? ls.stderr.toString("utf8").trim().split("\n")[0]})` };
  const current = new Map<string, string[]>();
  for (const line of ls.stdout.toString("latin1").split("\0")) {
    const m = /^(\d{6}) blob ([0-9a-f]+)\t([\s\S]*)$/.exec(line);
    if (!m || !REGULAR(m[1]!) || !PAGE_FILE.test(m[3]!)) continue;
    current.set(m[2]!, [...(current.get(m[2]!) ?? []), m[3]!]);
  }
  return { github: name.slug, remote, branch, tip, intros, current };
}

/** A latin1 name as UTF-8 text, or null where its bytes aren't UTF-8. */
function utf8Text(name: string): string | null {
  const text = Buffer.from(name, "latin1").toString("utf8");
  return Buffer.from(text, "utf8").equals(Buffer.from(name, "latin1")) ? text : null;
}

/** Up to three of `paths`, and how many more: hundreds of files can share a name, or their content. */
const some = (paths: string[]) => `${paths.slice(0, 3).join(", ")}${paths.length > 3 ? ` and ${paths.length - 3} more` : ""}`;

/**
 * The page's file in `named` and its pin, from the page's blob ids; or why adopt names none.
 * One path holds the content at the tip: that path, at the newest commit that gave it the
 * content, else at the tip (a merge, which isn't diffed, moved it there). None does: the one
 * path that had it, at its newest such commit (the file changed since, and `stale` says so).
 */
function pinFor(named: Named, ids: string[]): { entry: SourceEntry } | { reason: string } {
  const where = `${named.remote}/${named.branch}`;
  const intros = ids.flatMap((id) => named.intros.get(id) ?? []).sort((a, b) => a.seq - b.seq);
  const current = [...new Set(ids.flatMap((id) => named.current.get(id) ?? []))].sort();
  const paths = current.length ? current : [...new Set(intros.map((i) => i.path))].sort();
  if (!paths.length) return { reason: `no commit on ${where} gave a file this content` };
  if (paths.length > 1) {
    const shown = some(paths.map((p) => utf8Text(p) ?? Buffer.from(p, "latin1").toString("utf8")));
    return { reason: `its content is in ${paths.length} files on ${where} (${shown}): add \`sources\` by hand` };
  }
  const path = paths[0]!;
  const commit = intros.find((i) => i.path === path)?.commit ?? named.tip;
  const text = utf8Text(path);
  if (text === null) return { reason: `its file's path on ${where} isn't UTF-8, which \`sources\` can't name` };
  const entry = { repo: named.github, path: text, commit };
  const parsed = parseSources([entry]);
  return "problem" in parsed ? { reason: `\`sources\` can't name it: ${parsed.problem}` } : { entry };
}

export { sourcesLines };

type Field = (typeof REQUIRED_FIELDS)[number];
const KNOWN_FIELDS = new Set<string>([...REQUIRED_FIELDS, ...OPTIONAL_FIELDS]);

/**
 * The config with `keys` added to `frontmatter.extra_fields`, its comments and everything else
 * byte for byte; or why not: YAML wouldn't write it back as it was, or the result wouldn't be
 * a config that loads, the same but for those keys.
 */
export function withExtraFields(text: string, keys: string[], verb = "adopt"): { text: string } | { why: string } {
  return withListed(text, ["frontmatter", "extra_fields"], keys, verb);
}

/** The config with `items` added to the list at `path`, by the same care: only them, or the reason it can't be. */
export function withListed(text: string, path: readonly [string, ...string[]], items: readonly unknown[], verb: string): { text: string } | { why: string } {
  const doc = parseDocument(text);
  const cannot = { why: `${verb} couldn't add them and keep a config that loads, the same but for them` };
  let next: string;
  if (!doc.errors.length && doc.toString({ lineWidth: 0 }) === text) {
    try {
      const list = doc.getIn(path);
      if (isSeq(list)) for (const k of items) list.add(doc.createNode(k));
      else doc.setIn(path, doc.createNode(items));
    } catch {
      return cannot; // the key above it holding something other than a mapping
    }
    next = doc.toString({ lineWidth: 0 });
  } else {
    // YAML would write it differently (a flow mapping inside, say): where the top level is a
    // block mapping without the key, the list goes after the last line, as text.
    if (doc.errors.length || !isMap(doc.contents) || doc.contents.flow || doc.has(path[0]))
      return { why: `YAML wouldn't write this config back byte for byte, and ${verb} can't append to it` };
    const eol = text.includes("\r\n") ? "\r\n" : "\n";
    const lines = stringify(nested(path, items), { lineWidth: 0 }).trimEnd().split("\n");
    next = `${text}${text === "" || text.endsWith("\n") ? "" : eol}${lines.join(eol)}${eol}`;
  }
  const want = withIn(parseYaml(text, { schema: "core" }), path, items);
  let now: unknown;
  try {
    now = parseYaml(next, { schema: "core" });
  } catch {
    return cannot; // text appended after a document end (`...`), say
  }
  try {
    parseConfig(next); // as the loader will, which reads an option by its text
  } catch {
    return cannot;
  }
  return isDeepStrictEqual(now, want) ? { text: next } : cannot;
}

const nested = (path: readonly string[], items: readonly unknown[]): unknown => path.reduceRight<unknown>((inner, key) => ({ [key]: inner }), items);
/** `value` with `items` after what the list at `path` has. */
const withIn = (value: unknown, [key, ...rest]: readonly string[], items: readonly unknown[]): unknown =>
  key === undefined ? [...((value as unknown[] | null | undefined) ?? []), ...items] : { ...(value as object), [key]: withIn((value as Record<string, unknown> | null | undefined)?.[key], rest, items) };

/** A page's line ending: its frontmatter's opening line's, else its first line's. */
function eol(text: string): "\n" | "\r\n" {
  return frontmatterSpan(text)?.eol ?? (/^[^\n]*\r\n/.test(text) ? "\r\n" : "\n");
}

/** A page file, as adopt reads it. */
export interface Source {
  abs: string;
  path: string;
  /** Directories from the knowledge root down to the page. */
  dirs: string[];
  stem: string;
  /** A category index (Docusaurus routes it by its directory). */
  index: boolean;
  text: string;
  data: Record<string, unknown> | null;
  body: string;
  /** Why adopt can't add to it, found from the file alone. */
  problem?: string;
}

function read(abs: string, repo: string, knowledge: string): Source {
  const path = relative(repo, abs).split(sep).join("/");
  const parts = relative(knowledge, abs).split(sep);
  const stem = parts.pop()!.replace(/\.md$/, "");
  const text = readFileSync(abs, "utf8");
  const src = { abs, path, dirs: parts, stem, index: isCategoryIndex(stem, parts.at(-1)), text, data: null, body: text };
  const shared = hardLinked(abs, "adopt");
  if (shared) {
    // Never written, but its own id is still the page's: read it, for the count.
    const doc = splitFrontmatter(text);
    return { ...src, data: doc.data, body: doc.body, problem: shared };
  }
  if (text.startsWith("\ufeff")) return { ...src, problem: "it starts with a byte-order mark, which Docsworth doesn't read frontmatter past; remove it, then rerun adopt" };
  const doc = splitFrontmatter(text);
  if (!doc.data) {
    if (doc.error === "missing frontmatter block") return { ...src, data: {} };
    return { ...src, problem: `its frontmatter doesn't parse: ${doc.error}` };
  }
  const span = frontmatterSpan(text)!;
  const contents = parseDocument(text.slice(span.start, span.end)).contents;
  // The loader reads a flow mapping: its data stays, so its own id is counted, though it's left.
  if (!isMap(contents) || contents.flow) return { ...src, data: doc.data, body: doc.body, problem: "its frontmatter is a flow mapping (`{…}`); adopt adds fields to a block mapping only" };
  return { ...src, data: doc.data, body: doc.body };
}

/** What serves the pages at URLs a new id could move, as far as the repo says. */
export type Site = "mkdocs" | "docusaurus" | "none";

const FOLDER_INDEX = /^(?:index|readme)$/i;

/**
 * The site the pages are for: MkDocs where it builds them. Docusaurus wherever anything says a site,
 * since its config can sit beside the pages or stay in another repo: a site's file, a key only it
 * reads, or a page named after its directory, which only it makes an index.
 */
function siteOf(sources: Source[], repo: string, knowledge: string): Site {
  if (siteBuilding(repo, knowledge)?.kind === "mkdocs") return "mkdocs";
  const says = (s: Source) => (s.index && !FOLDER_INDEX.test(s.stem)) || Object.keys(s.data ?? {}).some((k) => k === "slug" || k.startsWith("sidebar_"));
  return sources.some(says) || holdsSite(repo) ? "docusaurus" : "none";
}

/** A file's or folder's name as an id: as it is where it's one, else its letters and digits, unaccented and lower case, a dash for each run of anything else. "" where nothing is left. */
function idFrom(name: string): string {
  if (ID_RE.test(name)) return name;
  return name.normalize("NFKD").replace(/\p{M}+/gu, "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
}

/** An id a page's path makes. `turn`: where several pages end up with one, the lowest goes first. */
interface PathId {
  id: string;
  of: "file name" | "directory" | "path";
  turn: number;
}

/**
 * The id each page's path makes, where nothing depends on it: its file name, and where other pages have
 * that name too, its folders before it, nearest first, as few as tell it from them and from the ids pages
 * have (`holders`). An index goes by its directory, and so does a page whose name has nothing an id can keep.
 * Every page takes part, one with an id of its own too: a page adopted later gets the id it would have got
 * with the rest.
 */
function pathIds(sources: Source[], holders: ReadonlyMap<string, Source[]>): Map<Source, PathId> {
  const made = new Map<Source, PathId & { folders: string[] }>();
  for (const s of sources) {
    const index = FOLDER_INDEX.test(s.stem);
    const name = index ? "" : idFrom(unprefixed(s.stem));
    const dirs = s.dirs.map((d) => idFrom(unprefixed(d)));
    const folders = dirs.filter(Boolean);
    const directory = folders.join("-") || (index && !dirs.length ? "index" : "");
    // A file whose name is the id as written goes first, then any other file, index.md, README.md, and last a page that lost a name on the way.
    if (name) made.set(s, { id: name, of: "file name", turn: name === s.stem ? 0 : 1, folders });
    else if (directory) made.set(s, { id: directory, of: "directory", turn: !index || dirs.includes("") ? 4 : /^index$/i.test(s.stem) ? 2 : 3, folders: [] });
  }
  // Each id, and the pages that have it, want it, or wanted it and moved on. It only grows, so what comes of it is the same in any order.
  const wanted = new Map([...holders].map(([id, pages]) => [id, new Set(pages)]));
  const want = (id: string, s: Source) => wanted.set(id, (wanted.get(id) ?? new Set()).add(s));
  for (const [s, { id }] of made) want(id, s);
  for (let again = true; again; ) {
    again = false;
    for (const [s, m] of made) {
      if (wanted.get(m.id)!.size === 1 || !m.folders.length) continue;
      const id = `${m.folders.at(-1)}-${m.id}`;
      made.set(s, { id, of: "path", turn: 1, folders: m.folders.slice(0, -1) });
      want(id, s);
      again = true;
    }
  }
  return made;
}

/**
 * Each page's id, or why it gets none: its own, else its file name, unique across the root. On an MkDocs
 * site, and where there's none, a page's URL doesn't come from its id, so its whole path can make one.
 */
export function assignIds(sources: Source[], site: Site): Map<Source, { id: string } | { problem: string }> {
  const out = new Map<Source, { id: string } | { problem: string }>();
  const docusaurus = site === "docusaurus";
  const holders = new Map<string, Source[]>(); // id → pages with it as their own
  const wanting = new Map<string, Source[]>(); // id → pages whose file name (or path) makes it
  const add = (m: Map<string, Source[]>, id: string, s: Source) => m.set(id, [...(m.get(id) ?? []), s]);
  // Docusaurus routes a page by its directories and its id, else its file name: a new id
  // moves it, unless a slug pins it where it is. MkDocs routes by the file's path alone.
  const keep = (s: Source, baseId: string) => (docusaurus ? ` and, on a Docusaurus site, \`slug: /${[...s.dirs.map(unprefixed), baseId].join("/")}\` to keep its URL` : "");
  const dirId = (s: Source) => (s.dirs.length ? s.dirs.map(unprefixed).join("-").toLowerCase().replace(/[^a-z0-9-]+/g, "-") : "index");
  const without: Source[] = []; // the pages with no id of their own
  for (const s of sources) {
    if (!s.data) continue;
    if (s.problem) {
      // A page adopt leaves keeps its own id, if the loader can read one: no other page gets it.
      if (typeof s.data.id === "string" && ID_RE.test(s.data.id)) add(holders, s.data.id, s);
      continue;
    }
    if (s.data.id === undefined) without.push(s);
    else if (typeof s.data.id === "string" && ID_RE.test(s.data.id)) add(holders, s.data.id, s);
    else out.set(s, { problem: `its id \`${String(s.data.id)}\` isn't a Docsworth id (lowercase letters, digits and dashes): set one by hand${keep(s, String(s.data.id))}` });
  }
  const made = docusaurus ? null : pathIds(sources, holders);
  for (const s of without) {
    if (docusaurus && s.index) {
      out.set(s, {
        problem: `a category index: Docusaurus routes it by its directory, so it takes no id from its file name. Set an \`id\` by hand (say \`${dirId(s)}\`) and, on a Docusaurus site, \`slug: /${s.dirs.map(unprefixed).join("/")}\` to keep its URL`,
      });
      continue;
    }
    const name = unprefixed(s.stem);
    const id = made ? made.get(s)?.id : name;
    if (id !== undefined && ID_RE.test(id)) add(wanting, id, s);
    else {
      const what = made && FOLDER_INDEX.test(s.stem) ? `its directory doesn't make an id (\`${s.dirs.join("/")}\`` : `its file name doesn't make an id (\`${name}\``;
      out.set(s, { problem: `${what}: lowercase letters, digits and dashes only): set an \`id\` by hand${keep(s, name)}` });
    }
  }
  const others = (all: Source[], s: Source) => some(all.filter((o) => o !== s).map((o) => o.path));
  const turn = (s: Source) => made?.get(s)?.turn ?? 0;
  for (const [id, pages] of holders) {
    for (const s of pages) out.set(s, pages.length === 1 ? { id } : { problem: `its id \`${id}\` is also on ${others(pages, s)}: set one by hand${keep(s, id)}` });
  }
  for (const [id, pages] of wanting) {
    for (const s of pages) {
      const all = [...(holders.get(id) ?? []), ...pages.filter((o) => turn(o) <= turn(s))];
      out.set(s, all.length === 1 ? { id } : { problem: `its ${made?.get(s)?.of ?? "file name"} makes the id \`${id}\`, which ${others(all, s)} has or would get too: set an \`id\` by hand${keep(s, id)}` });
    }
  }
  return out;
}

export function adoptRepo(root: string, opts: AdoptOptions): AdoptResult {
  if (opts.team !== undefined && !SLUG_RE.test(opts.team))
    throw new AdoptError(`--team \`${opts.team}\` isn't a team slug (like \`platform\`: no @, no org)`);
  const reviewEvery = opts.reviewEvery ?? "90d";
  if (!DURATION_RE.test(reviewEvery)) throw new AdoptError(`--review-every \`${reviewEvery}\` isn't a period like 30d, 12w, 6m or 1y`);
  const { repo, config, configPath, knowledge } = repoPaths(root);
  const codeowners = loadCodeowners(repo);
  // --dates-from's sources, refused before any page is read: a wrong path changes no byte.
  const dating = opts.datesFrom?.length
    ? {
        sources: opts.datesFrom.map((dir) => {
          const index = contentIndex(resolve(dir));
          if ("refused" in index) throw new AdoptError(`--dates-from \`${dir}\` ${index.refused}`);
          return index;
        }),
        own: (() => {
          const index = contentIndex(repo);
          return "refused" in index ? null : index;
        })(),
        /** By page path: the index whose date it got, or "today". */
        by: new Map<string, ContentIndex | "today">(),
      }
    : null;
  // Each --dates-from repo as a source pages can name, or why it can't be one.
  const naming =
    dating && opts.sources !== false
      ? (() => {
          const top = gitAt(repo, ["rev-parse", "--show-toplevel"], NO_FETCH);
          const knowledgeTop = top.status === 0 && top.stdout.trim() ? realpathSync(top.stdout.trim()) : null;
          return new Map(dating.sources.map((index) => [index, nameSource(index, config, knowledgeTop)]));
        })()
      : null;

  const found = { files: [] as string[], symlinks: [] as string[] };
  walk(knowledge, found);
  const result: AdoptResult = { dryRun: opts.dryRun === true, adopted: [], madeIds: [], unchanged: [], left: [], hints: [], linksRewritten: 0, linksLeft: [], extraFields: [] };
  const rel = (abs: string) => relative(repo, abs).split(sep).join("/");
  for (const abs of found.symlinks) result.left.push({ path: rel(abs), reason: symlinkReason("adopt") });

  const sources = found.files.sort().map((abs) => read(abs, repo, knowledge));
  const site = siteOf(sources, repo, knowledge);
  const ids = assignIds(sources, site);
  const knowledgeRel = rel(knowledge);
  const own = dating ? { dates: new Map<string, string>(), why: null } : lastCommitDates(repo, knowledgeRel);
  const dates = own.dates;
  if (own.why) result.hints.push(`this repository's history couldn't be read, so its pages are dated today: ${own.why}`);
  // Its own history unread, pages it would have dated are dated today: said, not silent.
  const ownUnread = wontRead(repo);
  if (ownUnread) result.hints.push(`this repository's history wasn't read, so pages it would date are dated today: it ${ownUnread}`);
  const today = formatDate(utcToday(opts.now));
  const unowned = new Map<string, string[]>(); // CODEOWNERS problem → pages --team owns despite it
  const writes: { abs: string; text: string; inside: string }[] = [];
  const unknownKeys = new Set<string>();
  const leftDests: LeftLink[] = []; // the links left, with CommonMark's destination for each

  /**
   * A page's date. Without --dates-from, its last commit here by path, else today. With it, by
   * content: the newest commit with its bytes in a --dates-from repo (a copy committed here
   * mustn't beat its source), else in this repo's own history, else today.
   */
  const dateFor = (s: Source): string => {
    if (!dating) return dates.get(s.path) || today;
    let pick = copiedFrom(s);
    if (!pick && dating.own) {
      const date = newestIn(dating.own, readFileSync(s.abs));
      if (date) pick = { date, from: dating.own };
    }
    dating.by.set(s.path, pick ? pick.from : "today");
    return pick ? pick.date : today;
  };

  /** The --dates-from repo whose history has the page's bytes, at the newest date, and that date; null when none has them. */
  const copies = new Map<string, { date: string; from: ContentIndex } | null>();
  const copiedFrom = (s: Source): { date: string; from: ContentIndex } | null => {
    if (!dating) return null;
    if (copies.has(s.path)) return copies.get(s.path)!;
    const bytes = readFileSync(s.abs);
    let pick: { date: string; from: ContentIndex } | null = null;
    for (const index of dating.sources) {
      const date = newestIn(index, bytes);
      if (date && (!pick || date > pick.date)) pick = { date, from: index };
    }
    copies.set(s.path, pick);
    return pick;
  };

  /**
   * The `sources` entry naming the file a page was copied from, or why it gets none; null where
   * none is asked for: sources are off, the page has its own `sources`, or no --dates-from repo
   * has its content, or the one that has it can't be named (said once, for the repo).
   */
  const pinOf = (s: Source): { entry: SourceEntry } | { reason: string } | null => {
    if (!naming || s.data!.sources !== undefined) return null;
    const pick = copiedFrom(s);
    const named = pick && naming.get(pick.from);
    if (!pick || !named || "why" in named) return null;
    return pinFor(named, blobIds(readFileSync(s.abs), pick.from.format));
  };
  const pinned = new Map<string, { entry: SourceEntry } | { reason: string }>(); // by page path

  /** The fields a page lacks, as lines to insert, and its frontmatter with them added; or why it gets none. */
  const addedFields = (s: Source, missing: Field[]): { lines: string; merged: Record<string, unknown>; ownerProblem?: string } | { problem: string } => {
    // A date adopt gave a page that says it's canonical would make it citable unverified (R5).
    if (s.data!.status === "canonical" && missing.includes("last_verified"))
      return { problem: "it says `status: canonical` but carries no `last_verified`, and adopt dates no verification it didn't see: set `status: draft`, or verify it by hand" };
    const id = ids.get(s)!;
    if ("problem" in id) return id;
    const owner = missing.includes("owner_team") ? ownerFor(s.path, codeowners, config, opts.team) : { team: String(s.data!.owner_team) };
    if (!("team" in owner)) return owner;
    const values: Record<Field, string> = {
      title: firstHeading(s.body) ?? s.stem,
      id: id.id,
      // The root's own name, and none above it: those can be the code's (`services/checkout/docs`).
      type: typeFor([posix.basename(knowledgeRel), ...s.dirs]),
      status: "draft",
      owner_team: owner.team,
      last_verified: missing.includes("last_verified") ? dateFor(s) : "",
      review_every: reviewEvery,
    };
    const merged = { ...s.data, ...Object.fromEntries(missing.map((f) => [f, values[f]])) };
    const valid = validateFrontmatter(merged);
    if (!valid.ok) return { problem: `its own frontmatter isn't valid (${valid.issues.map((i) => i.message).join("; ")}); fix it, then rerun adopt` };
    const lines = missing.map((f) => `${f}: ${yamlScalar(values[f], f === "title" || f === "id")}${eol(s.text)}`).join("");
    return { lines, merged, ownerProblem: "problem" in owner ? owner.problem : undefined };
  };

  /** A page with every field: adopt adds none, but leaves it alone if its id or values aren't valid. */
  const asItIs = (s: Source): { lines: string; merged: Record<string, unknown>; ownerProblem?: undefined } | { problem: string } => {
    const id = ids.get(s);
    if (id && "problem" in id) return id;
    const valid = validateFrontmatter(s.data!);
    if (!valid.ok) return { problem: `its own frontmatter isn't valid (${valid.issues.map((i) => i.message).join("; ")}); fix it, then rerun adopt` };
    return { lines: "", merged: s.data! };
  };

  const links: LinkContext = { repo, knowledgeRel, pages: new Set(sources.map((s) => s.path)), byDir: new Map(), moved: new Set(), aliases: new Map(), staticDirs: config.static_dirs };
  for (const s of sources) {
    const dir = posix.dirname(s.path);
    links.byDir.set(dir, [...(links.byDir.get(dir) ?? []), s.path]);
    const route = siteRoute([...s.dirs, `${s.stem}.md`].join("/"), s.data?.slug, site === "docusaurus" ? s.data?.id : undefined);
    if (route === null) continue;
    links.moved.add(s.path);
    links.aliases.set(route, [...(links.aliases.get(route) ?? []), s.path]);
  }

  for (const s of sources) {
    const leave = (reason: string) => result.left.push({ path: s.path, reason });
    if (s.problem || !s.data) {
      leave(s.problem!);
      continue;
    }
    const missing = REQUIRED_FIELDS.filter((f) => s.data![f] === undefined);
    let fields = missing.length ? addedFields(s, missing) : asItIs(s);
    if ("problem" in fields) {
      leave(fields.problem);
      continue;
    }
    // Where it was copied from, read now, before any page is written: the report counts it.
    if (naming) copiedFrom(s);
    // The file it was copied from, after the fields adopt adds: checked with them below.
    const pin = pinOf(s);
    if (pin) pinned.set(s.path, pin);
    if (pin && "entry" in pin) fields = { ...fields, lines: fields.lines + sourcesLines([pin.entry], eol(s.text)), merged: { ...fields.merged, sources: [pin.entry] } };
    const converted = convertLinks(s, links);
    result.linksLeft.push(...converted.left.map((l) => ({ path: s.path, link: l.link, why: l.why })));
    leftDests.push(...converted.left);
    if (!fields.lines && !converted.edits.length) {
      result.unchanged.push(s.path);
      continue;
    }

    const span = frontmatterSpan(s.text);
    const bodyStart = span?.bodyStart ?? 0;
    const edits: Edit[] = converted.edits.map((e) => ({ ...e, start: e.start + bodyStart, end: e.end + bodyStart }));
    if (fields.lines) edits.push(span ? { start: span.start, end: span.start, insert: fields.lines } : { start: 0, end: 0, insert: `---${eol(s.text)}${fields.lines}---${eol(s.text)}` });
    const next = applyEdits(s.text, edits);

    // The page's own keys must say what they said, and its body be what the link edits made it.
    const after = splitFrontmatter(next);
    if (!after.data || after.body !== applyEdits(s.body, converted.edits) || !isDeepStrictEqual(after.data, fields.merged)) {
      leave("adding fields to its frontmatter would change what the page's own keys say; add them by hand");
      continue;
    }
    writes.push({ abs: s.abs, text: next, inside: knowledge });
    result.adopted.push(s.path);
    const id = fields.merged.id as string;
    if (site !== "docusaurus" && s.data.id === undefined && id !== s.stem) result.madeIds.push({ path: s.path, id });
    for (const key of Object.keys(fields.merged)) if (!KNOWN_FIELDS.has(key)) unknownKeys.add(key);
    result.linksRewritten += converted.edits.length;
    if (fields.ownerProblem) unowned.set(fields.ownerProblem, [...(unowned.get(fields.ownerProblem) ?? []), s.path]);
  }

  // Root-relative files a docs site serves from a `static/` directory the config doesn't list.
  const fromStatic = new Map<string, number>();
  // Read as lint reads them, by CommonMark's destination (`\\/img/x.png` and `/img/x%2Epng` too).
  const candidates = leftDests.filter((l) => l.why === NAMES_NO_PAGE && l.dest.startsWith("/") && isAttachment(shownPath(linkPath(l.dest))));
  const dirs = candidates.length ? staticDirsIn(repo) : [];
  for (const l of candidates) {
    const target = shownPath(linkPath(l.dest)).replace(/^\/+/, "");
    const dir = dirs.find((d) => servedFrom(repo, d, target));
    if (dir) fromStatic.set(dir, (fromStatic.get(dir) ?? 0) + 1);
  }
  if (fromStatic.size) {
    // The whole list, the config's and these: a second `static_dirs:` key would be invalid YAML.
    // Written as one flow list, so YAML quotes what a flow list would split (`website/a,b/static`).
    const seq = new Document([...config.static_dirs, ...fromStatic.keys()]);
    if (isSeq(seq.contents)) seq.contents.flow = true;
    const list = `static_dirs: ${seq.toString({ flowCollectionPadding: false, lineWidth: 0 }).trimEnd()}`;
    const n = [...fromStatic.values()].reduce((a, b) => a + b, 0);
    const where = config.static_dirs.length ? `set \`${list}\` in` : `add \`${list}\` to`;
    const found = [...fromStatic.keys()];
    // One inside another directory named static could be a monorepo's `static` package holding a
    // site, or a site root's own `static/` asset folder: nothing here tells them apart, so ask.
    const outer = found.flatMap((d) => dirs.filter((a) => d.startsWith(`${a}/`)));
    if (outer.length)
      result.hints.push(
        `if your docs site serves ${found.join(" and ")} at its root (it's inside ${[...new Set(outer)].join(" and ")}, which may be the root instead), ${where} ${CONFIG_PATH}: ${n === 1 ? "1 link names a file" : `${n} links name files`} there`,
      );
    else
      result.hints.push(`${where} ${CONFIG_PATH}: ${n === 1 ? "1 link names a file" : `${n} links name files`} a docs site serves from ${found.join(" and ")}, and lint reads them there once it's listed`);
  }

  for (const [problem, paths] of unowned) {
    const n = paths.length === 1 ? "1 adopted page" : `${paths.length} adopted pages`;
    const line = problem === "no_rule" ? codeownersLine(knowledgeRel, config.github.org, opts.team!, paths) : null;
    // Put last, a line for the whole folder would take each page that has a team from it.
    const first = [...result.adopted, ...result.unchanged].some((p) => matchRule(codeowners, p)) ? " as its first line" : "";
    result.hints.push(
      problem !== "no_rule"
        ? `${problem}: lint fails on ${n} until CODEOWNERS names one team of \`${config.github.org}\` for them`
        : line
          ? `add \`${line}\` to ${codeowners.path ?? "CODEOWNERS"}${first}: no rule there covers ${n}, and lint needs one team for each`
          : `give \`${knowledgeRel}/\` one team in ${codeowners.path ?? "CODEOWNERS"}: no line adopt can write matches it, and lint needs one team for each of ${n}`,
    );
  }
  const listed = new Set(config.frontmatter.extra_fields);
  const added = [...unknownKeys].filter((k) => !listed.has(k)).sort();
  if (added.length) {
    const shared = existsSync(configPath) && lstatSync(configPath).nlink > 1 ? lstatSync(configPath).nlink : 0;
    const next = shared ? { why: `it has ${shared} hard links, and adopt writes no file another path shares` } : withExtraFields(readFileSync(configPath, "utf8"), added);
    if ("why" in next) result.hints.push(`add ${added.map((k) => `\`${k}\``).join(", ")} to frontmatter.extra_fields in ${CONFIG_PATH} by hand: ${next.why}`);
    else {
      result.extraFields = added;
      writes.push({ abs: configPath, text: next.text, inside: repo });
    }
  }

  if (!opts.dryRun) {
    // The walk followed no link; this checks again, before the first write, that each file is
    // still a regular file where it was. (Defense in depth: no test races the walk.)
    for (const w of writes) {
      if (!lstatSync(w.abs).isFile() || lstatSync(w.abs).nlink > 1 || !within(w.inside, realpathSync(w.abs))) throw new AdoptError(`${rel(w.abs)} changed while adopt ran; nothing written`);
    }
    for (const w of writes) writeFileSync(w.abs, w.text);
  }
  if (dating) {
    // Counted over the pages adopted: a page left after it was dated got no date.
    const count = (index: ContentIndex) => result.adopted.filter((path) => dating.by.get(path) === index).length;
    result.datedFrom = dating.sources.map((index) => ({ repo: index.repo, pages: count(index) }));
    if (dating.own && count(dating.own)) result.datedFrom.push({ repo: dating.own.repo, pages: count(dating.own) });
    result.datedToday = result.adopted.filter((path) => dating.by.get(path) === "today");
  }
  if (naming) {
    // Counted over the pages adopt read through: adopted, or unchanged (a copy with every field
    // whose file adopt can't name still says why).
    const read = new Set([...result.adopted, ...result.unchanged]);
    const adopted = sources.filter((s) => read.has(s.path));
    result.sourcesFrom = [...naming].map(([index, named]) => {
      const mine = adopted.filter((s) => copiedFrom(s)?.from === index);
      return {
        repo: index.repo,
        github: "why" in named ? null : named.github,
        branch: "why" in named ? null : named.branch,
        pinned: mine.filter((s) => "entry" in (pinned.get(s.path) ?? {})).length,
        matched: mine.length,
        why: "why" in named ? named.why : null,
      };
    });
    result.unpinned = adopted.flatMap((s) => {
      const p = pinned.get(s.path);
      return p && "reason" in p ? [{ path: s.path, reason: p.reason }] : [];
    });
  }
  return result;
}

/**
 * Directories named `static` in the repo, however deep (hidden directories, links and
 * `node_modules` aside): where a docs site keeps the files it serves at its root.
 */
function staticDirsIn(repo: string): string[] {
  const out: string[] = [];
  const walk = (dir: string) => {
    let entries;
    try {
      entries = readdirSync(join(repo, dir), { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (!e.isDirectory() || e.name.startsWith(".") || e.name === "node_modules") continue;
      const p = dir ? `${dir}/${e.name}` : e.name;
      if (e.name === "static") out.push(p);
      walk(p); // a static directory can hold another (a monorepo's `static` package)
    }
  };
  walk("");
  return out.sort();
}

/**
 * The CODEOWNERS line giving the knowledge root to `team`, its whitespace and `#` escaped; null
 * unless CODEOWNERS's own parser reads it as giving each of `paths` to that team.
 */
export function codeownersLine(knowledgeRel: string, org: string, team: string, paths: string[]): string | null {
  const pattern = `/${knowledgeRel.replace(/[\s#\\]/g, (c) => `\\${c}`)}/`;
  const line = `${pattern} @${org}/${team}`;
  const co = parseCodeowners(line);
  const ok = paths.every((p) => {
    const owner = resolveTeamOwner(co, p, org);
    return owner.ok && owner.team === team;
  });
  return !co.errors.length && ok ? line : null;
}

/**
 * The owning team: CODEOWNERS's, else --team (with what's wrong in CODEOWNERS: `no_rule`, or
 * the problem's description), else why there's none.
 */
export function ownerFor(path: string, co: Codeowners, config: Config, team: string | undefined): { team: string; problem?: string } | { problem: string } {
  const owner = resolveTeamOwner(co, path, config.github.org);
  if (owner.ok) return { team: owner.team };
  if (team) return { team, problem: owner.problem.kind === "no_rule" ? "no_rule" : describeOwnershipProblem(owner.problem, config.github.org) };
  return { problem: `no owning team: ${describeOwnershipProblem(owner.problem, config.github.org)}; pass --team <slug>, or give the path one team in CODEOWNERS` };
}

interface LinkContext {
  /** Directories a docs site serves at its root (config `static_dirs`). */
  staticDirs: readonly string[];
  /** Pages a slug, or on a Docusaurus site an own id, puts at another URL than their file's. */
  moved: Set<string>;
  /** The route each such page answers to instead, without a leading slash → its page files. */
  aliases: Map<string, string[]>;
  repo: string;
  /** The knowledge root, repo-relative. */
  knowledgeRel: string;
  /** Every page file under the knowledge root, repo-relative. */
  pages: Set<string>;
  /** Page files by their directory. */
  byDir: Map<string, string[]>;
}

/**
 * The page files a link's path could mean, read each way a Docusaurus site or GitHub reads
 * it (R2). A root-relative path is read from the knowledge root, from the repo root, and
 * without a leading `/docs`; a relative one from the page's directory, and from a category
 * index's URL. Each reading names `p` itself, `p.md`, or the category index in directory `p`.
 */
function pagesNamed(path: string, s: Source, ctx: LinkContext): string[] {
  const bare = path.replace(/\/+$/, "");
  const root = ctx.knowledgeRel;
  const bases: string[] = [];
  const named = new Set<string>();
  if (path.startsWith("/")) {
    const rest = bare.replace(/^\/+/, "");
    bases.push(posix.join(root, rest), rest);
    if (rest === "docs" || rest.startsWith("docs/")) bases.push(posix.join(root, rest.slice("docs".length)));
    // A page a slug or an id moved answers to its route too: a reading that names it.
    for (const r of [rest, ...(rest === "docs" || rest.startsWith("docs/") ? [rest.slice("docs".length).replace(/^\//, "")] : [])])
      for (const p of ctx.aliases.get(r) ?? []) named.add(p);
  } else {
    const dir = posix.dirname(s.path);
    bases.push(posix.join(dir, bare));
    // A category index's URL is its directory, with no trailing slash, so a browser reads its
    // relative links from the directory above.
    if (s.index && dir !== root) bases.push(posix.join(posix.dirname(dir), bare));
    // And the routes the site resolves them to, from the page's URL (its directories without
    // their number prefixes): a page a slug or an id puts there is named too.
    const urlDir = posix.join(".", ...s.dirs.map(unprefixed));
    const routes = [posix.join(urlDir, bare), ...(s.index && s.dirs.length ? [posix.join(posix.dirname(urlDir), bare)] : [])];
    for (const r of routes) for (const p of ctx.aliases.get(posix.normalize(r).replace(/^\.(\/|$)/, "").replace(/\/+$/, "")) ?? []) named.add(p);
  }
  for (const base of bases) {
    const b = posix.normalize(base || ".");
    if (ctx.pages.has(b)) named.add(b);
    if (ctx.pages.has(`${b}.md`)) named.add(`${b}.md`);
    for (const p of ctx.byDir.get(b) ?? []) if (isCategoryIndex(posix.basename(p, ".md"), b === root ? undefined : posix.basename(b))) named.add(p);
  }
  return [...named].sort();
}

// A name `resolveLink`'s decodeURI can't give back: it leaves %23 and %3F encoded, and a bare
// `%` makes it throw.
const NO_LINK_NAMES = /[%#?]/;

/**
 * A path segment written so CommonMark reads back the same name, inside a link and around
 * it: whitespace, controls, `<` `>` `(` `)` `\\`, and the backticks and brackets that could
 * open a code span or a link across it. `decodeURI` gives each back. Unicode stays as it is.
 */
function escapeSegment(segment: string): string {
  return segment.replace(/[\x00-\x20\x7f<>()\\`[\]]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase().padStart(2, "0")}`);
}

/** A destination's query and fragment, from its first `?` or `#` (as lint splits it). */
const suffixOf = (dest: string) => {
  const i = dest.search(/[?#]/);
  return i < 0 ? "" : dest.slice(i);
};

/** The same, as written: a backslash escaping that `?` or `#` kept with it. */
const rawSuffixOf = (raw: string) => {
  const i = raw.search(/\\?[?#]/);
  return i < 0 ? "" : raw.slice(i);
};

const NAMES_NO_PAGE = "it names no page";

/** One link's destination rewritten as a relative `.md` link to the page it names, or why not. */
function rewriteLink(span: LinkSpan, s: Source, ctx: LinkContext): { raw: string; dest: string } | { why: string } {
  const route = shownPath(linkPath(span.dest));
  // A relative route on a page a slug moved follows the slug's URL, not the file's.
  if (!route.startsWith("/") && ctx.moved.has(s.path) && typeof s.data?.slug === "string")
    return { why: "its page's slug gives it another URL, which a relative route follows: link it by hand" };
  const named = pagesNamed(route, s, ctx);
  if (!named.length) {
    // A page the site serves at the route through a number prefix: not followed, but listed.
    const viaPrefix = route.startsWith("/") ? routePages(ctx.repo, ctx.knowledgeRel, route.replace(/^\/+|\/+$/g, "")) : [];
    return { why: viaPrefix.length ? `on a docs site it's the route of ${viaPrefix.join(" or ")}, through a number prefix adopt doesn't follow: link it by hand` : NAMES_NO_PAGE };
  }
  if (named.length > 1) return { why: `it could name ${named.join(" or ")}: link the one you mean` };
  const target = named[0]!;
  // Its URL isn't its file's: which page the route meant is routing adopt doesn't model.
  if (ctx.moved.has(target)) return { why: `${target} has a slug or an id that gives it another URL: link it by hand` };
  const rel = posix.relative(posix.dirname(s.path), target);
  if (NO_LINK_NAMES.test(rel)) return { why: "its page's path holds `%`, `#` or `?`, which no link here can name: rename the file, or link it by hand" };
  let path = rel.split("/").map(escapeSegment).join("/");
  if (EXTERNAL.test(path)) path = `./${path}`; // a first segment that would read as a scheme
  const raw = path + rawSuffixOf(span.raw);
  // CommonMark must read it back as naming the page, with the query and fragment it had.
  const dest = readDestination(raw, span.angle);
  if (EXTERNAL.test(dest) || linkFault(ctx.repo, ctx.knowledgeRel, s.path, linkPath(dest), { aliases: (r) => ctx.aliases.get(r) ?? [], staticDirs: ctx.staticDirs }).target !== target || suffixOf(dest) !== suffixOf(span.dest))
    return { why: "adopt couldn't write a link that names it: link it by hand" };
  return { raw, dest };
}

/**
 * The page's links lint fails (R8, R8b), rewritten where they name one page, as edits to its
 * body; the rest, listed. If the rewritten body, parsed whole, wouldn't give the same links
 * with only the rewritten destinations changed, nothing on the page is rewritten.
 */
/** A link adopt leaves: as written, CommonMark's destination for it, and why. */
type LeftLink = { link: string; dest: string; why: string };

function convertLinks(s: Source, ctx: LinkContext): { edits: Edit[]; left: LeftLink[] } {
  // `fails`: lint fails it. `route`: lint takes it for a directory or an extensionless file
  // outside the knowledge root (`/guides` naming the repo's `guides/`), but on the site it's a
  // page's route; rewritten if it names one page, and otherwise left as lint accepts it.
  const judge = (dest: string): "fails" | "route" | null => {
    const path = dest && !EXTERNAL.test(dest) ? linkPath(dest) : "";
    if (!path) return null;
    const { target, fault, underRoot } = linkFault(ctx.repo, ctx.knowledgeRel, s.path, path, { aliases: (r) => ctx.aliases.get(r) ?? [], staticDirs: ctx.staticDirs });
    if (fault) return "fails";
    // (A file served from a static directory exists only there: it's no route.)
    const abs = join(ctx.repo, target);
    return !underRoot && existsSync(abs) && (posix.extname(target) === "" || statSync(abs).isDirectory()) ? "route" : null;
  };
  const edits: Edit[] = [];
  const left: LeftLink[] = [];
  const rewritten: LinkSpan[] = [];
  const renamed = new Map<string, string>(); // destination → its rewrite (one per page: same path, same page)
  const spans = linkSpans(s.body);
  for (const span of spans) {
    const verdict = judge(span.dest);
    if (!verdict) continue;
    const r = rewriteLink(span, s, ctx);
    if ("why" in r) {
      if (verdict === "fails" || r.why !== NAMES_NO_PAGE) left.push({ link: span.raw, dest: span.dest, why: r.why });
    } else {
      edits.push({ start: span.start, end: span.end, insert: r.raw });
      rewritten.push(span);
      renamed.set(span.dest, r.dest);
    }
  }
  const before = pageLinks(s.body);
  // A link CommonMark reads that adopt found nowhere in the source: listed, for lint to judge.
  const located = new Set(spans.map((sp) => sp.dest));
  for (const dest of new Set(before)) if (judge(dest) === "fails" && !located.has(dest)) left.push({ link: dest, dest, why: "adopt couldn't find where it's written: link it by hand" });
  // A whole parse, not linkSpans's: its markers hide what a destination holds (a backtick that
  // would open a code span across the rest of the line, say).
  if (edits.length && !isDeepStrictEqual(pageLinks(applyEdits(s.body, edits)), before.map((d) => renamed.get(d) ?? d))) {
    const why = "rewriting it would change how the page's links parse: link it by hand";
    return { edits: [], left: [...left, ...rewritten.map((sp) => ({ link: sp.raw, dest: sp.dest, why }))] };
  }
  return { edits, left };
}
