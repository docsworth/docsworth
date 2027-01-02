import { posix } from "node:path";
import { type Config, CONFIG_PATH, ConfigError, pageFolders, parseConfig } from "./config.js";
import { formatDate, subtractDuration, utcToday } from "./duration.js";
import { pageStatus } from "./gate.js";
import { BlobTooLargeError, type FetchLike, GitHubClient, GitHubError, type GitTreeEntry, type RepoInfo } from "./github.js";
import { checkTokenAccount, IdentityError, type ResolvedToken, resolveTokenFrom } from "./identity.js";
import { lineDiff } from "./line-diff.js";
import { printable } from "./printable.js";
import { knowledgeOf, type Page, type Repo } from "./repo.js";
import { amongPages, outsidePages, type Source, type SourceFile, type ToPin } from "./schema.js";
import { AMONG_PAGES } from "./source-rules.js";
import { ago, type Day, sinceWhen, type Waiting, waiting } from "./waiting.js";
import { tokenApi, urlForError } from "./url.js";

// Page sources (docs/format-spec.md, "Sources"): the files and folders a page describes, in other
// repositories or beside the pages in this one, each pinned to the commit the page was verified against. The check compares
// the entry at the pin with the entry at the repo's default branch, by walking git trees: the
// contents API follows symbolic links, so it can't say which object sits at a path. A folder's
// entry is its tree, whose id changes when anything in it does, so it costs no more than a file. Report
// only: nothing here decides what is served or cited.
//
// Three outcomes, never read as one another: unchanged, changed, and unchecked (with why). A
// read that fails is unchecked, so "GitHub didn't answer" can't pass as "nothing changed".

/** HTTP requests one run may make, retries included, before the rest are unchecked; a page names at most 20 sources. */
export const SOURCE_BUDGET = 1000;
const CONCURRENCY = 8;
/** The most of a file that's read to show its change, at the pin and now. */
const TEXT_MAX = 256 * 1024;

export interface SourceOptions {
  /** The knowledge repo (`github.repo`). A page may name a file of it only outside `pageFolders`; it's known by slug and by id. */
  knowledgeRepo?: string;
  /** Where its pages are (`knowledgeOf`). Not given, none of its files may be named. */
  pageFolders?: readonly string[];
  /** For someone an ACL answers to: whether they'd be shown `path`, of a file in the knowledge repo, as `[restricted page]` in the page's text. */
  hides?: (path: string) => boolean;
  budget?: number;
  /** Reads kept across runs, for one caller (`docsworth serve`'s, per login). */
  cache?: SourceCache;
  /**
   * Team mode: whether the person may read a repository (true, or why not), asked before
   * anything of it is read, the memo and the cache included: the server's token can read more
   * than the person, and a cache another person warmed would otherwise answer for them. In local
   * mode, whether it's the folder's own, the only one that's read (`localSources`).
   */
  canRead?: (repo: string) => Promise<true | string>;
  /** Told of each source as its outcome is known, with its place on its page, for a caller that won't wait for them all. */
  each?: (source: SourceReport, i: number) => void;
  /** Also read each modified file's two texts (`SourceReport.text`), for a person to see what changed. */
  texts?: boolean;
  /** Also ask when each change came (`SourceReport.changed_on`), for its team to know how long it has waited. */
  when?: boolean;
}

/** How long a repository and its head are kept in a SourceCache; commits and trees never change. */
export const HEAD_TTL_MS = 5 * 60_000;
const CACHE_KEPT = 5000;

/**
 * Successful reads kept across runs, for one caller only: what a token can read is that token's.
 * A commit or a tree is kept until there are too many; a repository and its default branch's
 * head for HEAD_TTL_MS, or `ttl`. A read that fails isn't kept.
 */
export class SourceCache {
  private readonly kept = new Map<string, { at: number; read: Promise<unknown> }>();
  /** `ttl`: how long a repository and its head are kept, 0 for not at all: asking a checkout for its own costs nothing. */
  constructor(
    private readonly now: () => number = () => Date.now(),
    private readonly ttl = HEAD_TTL_MS,
  ) {}

  get(key: string, expires: boolean): Promise<unknown> | undefined {
    const k = this.kept.get(key);
    if (!k) return undefined;
    if (expires && this.now() - k.at >= this.ttl) {
      this.kept.delete(key);
      return undefined;
    }
    return k.read;
  }

  put(key: string, read: Promise<unknown>): void {
    this.kept.set(key, { at: this.now(), read });
    read.catch(() => {
      if (this.kept.get(key)?.read === read) this.kept.delete(key);
    });
    while (this.kept.size > CACHE_KEPT) this.kept.delete(this.kept.keys().next().value!);
  }
}

export type SourceOutcome =
  | { state: "unchanged" }
  /** `compare_url`: empty in local mode, where no commit is known to be on GitHub. */
  | { state: "changed"; change: "modified" | "removed" | "not a file"; head: string; compare_url: string; file_url: string | null }
  | { state: "unchecked"; reason: string };

/** A modified file's text at its pin and now, line endings made the same; or why it isn't shown. */
export type SourceText = { before: string; after: string } | { why: string };

export interface SourceReport extends Source {
  outcome: SourceOutcome;
  /** Its path is a folder's, at its pin. Left out for a file, and where the pin wasn't read. */
  folder?: true;
  /** Only where it was asked for (`SourceOptions.texts`), of a file that was modified. */
  text?: SourceText;
  /** Only where it was asked for (`SourceOptions.when`), of one that changed: the day the change that still stands came onto the default branch; null where GitHub doesn't say. */
  changed_on?: Day | null;
  /** The day its commit was made (YYYY-MM-DD, UTC): how old the version the page names is. Left out where that wasn't read. */
  day?: string;
  /**
   * A page may name it, by its repository's id, with the knowledge repo given (`Reader.allowed`): only
   * then may a view answering to an ACL show its repository and path.
   */
  confirmed: boolean;
  /** It's in the knowledge repo itself: its text is that repository's, and can name its pages. */
  own?: true;
}

export interface PageSourceReport {
  id: string;
  title: string;
  path: string;
  owner_team: string;
  /** Why the page's `sources` is malformed: then nothing of it was checked. */
  problem: string | null;
  sources: SourceReport[];
}

/**
 * How a source's file at its repo's head compares with the file at its pin. Moving the pin ends
 * `stale`'s report of a change, so verify says which it was: a page copied from a file that
 * changed since may still describe the file as it was.
 */
export type PinChange = { state: "changed"; compare_url: string } | { state: "unchanged" } | { state: "unchecked"; reason: string };

/** A source verify may move: from the commit it was read at, to its repo's head. */
export interface Pin {
  repo: string;
  path: string;
  /** Null where the source had none yet: verify gives it its first. */
  from: string | null;
  to: string;
  /** It's a folder, not a file. */
  folder?: true;
  /** Set by `pinResolver`. */
  change?: PinChange;
}

/** A source whose pin stays. `confirmed`: as SourceReport's, so its repo and path may be shown. */
export interface PinLeft {
  repo: string;
  path: string;
  from: string | null;
  reason: string;
  confirmed: boolean;
}

export const SOURCE_REASONS = {
  repo: "GitHub doesn't show this repository to your token: it doesn't exist, or the token can't read it",
  sso: "the token isn't authorized for this organization's SAML single sign-on",
  commit: "the pinned commit isn't in the repository",
  absent: "the file isn't at the pinned commit",
  notFile: "it isn't a regular file or a folder at the pinned commit (a symbolic link or submodule)",
  truncated: "a directory on its path is too big for GitHub to list",
  noAnswer: "GitHub didn't answer (a rate limit, a server error or the network)",
  budget: (n: number) => `the request budget for this run (${n}) is spent`,
  knowledge: `it's ${AMONG_PAGES}`,
  hidden: "its path names a page you can't see",
  elsewhere: "it's in another repository, and those are read only where your pages are on GitHub",
  config: "the knowledge repository's config on GitHub couldn't be read, so where its pages are isn't known",
  unconfirmed: "a source whose repository couldn't be confirmed",
  gone: "the file is gone from the default branch: remove or replace this source",
  folderGone: "the folder is gone from the default branch: remove or replace this source",
  headNotFile: "it isn't a regular file on the default branch: remove or replace this source",
  notThere: "there's no such file on the repository's default branch",
  notFileThere: "it isn't a regular file or a folder on the repository's default branch (a symbolic link or submodule)",
  history: "GitHub doesn't give the default branch's history",
  folder: "it's a folder, and GitHub's comparison shows which of its files changed",
  noText: "GitHub didn't give the file's text",
  big: "the file is over 256 KB",
  binary: "the file isn't UTF-8 text",
  endings: "only its line endings changed",
  wasPage: "it was among the knowledge repository's pages at the commit this page names",
  hiddenLines: "what changed names a page you can't see, or is beside a line that does",
} as const;

/** A read that couldn't be made, and why: the source is unchecked, never changed or unchanged. */
class Unchecked extends Error {
  constructor(readonly reason: string) {
    super(reason);
  }
}

/** A source that isn't this person's to be told of, or that a page may not name, as far as can be told: said as it is wherever the source is. */
class Refused extends Unchecked {}

/** What's at a path, of what a page may name there; null for a symbolic link or a submodule. */
const kindOf = (e: Pick<GitTreeEntry, "type" | "mode">): "file" | "folder" | null => (e.type === "tree" ? "folder" : e.mode === "100644" || e.mode === "100755" ? "file" : null);
const FOLDER = { folder: true } as const;

/** A GitHub failure as the reason a source is unchecked. Anything else is a fault here, and thrown. */
function unchecked(err: unknown, notFound: string): Unchecked {
  if (err instanceof Unchecked) return err;
  if (!(err instanceof GitHubError)) throw err;
  if (err.rateLimited || err.status === 0 || err.status >= 500) return new Unchecked(SOURCE_REASONS.noAnswer);
  if (err.status === 403 && /\brequired\b/.test(err.headers?.get("x-github-sso") ?? "")) return new Unchecked(SOURCE_REASONS.sso);
  // 404 and 403 can't tell missing from private; 409 is an empty repository; 422 a sha GitHub can't read.
  if ([403, 404, 409, 422].includes(err.status)) return new Unchecked(notFound);
  return new Unchecked(`GitHub refused the read (HTTP ${err.status})`);
}

/** What a source is read by: GitHub, or for the knowledge repository a clone of it. */
export type SourceReads = Pick<GitHubClient, "getRepo" | "getBranchSha" | "getCommit" | "getTree" | "getBlob" | "listMoves" | "entriesAt" | "isIn">;

/**
 * GitHub reads for one run: memoized by what they name (commits and trees are immutable, so
 * sources in one directory and pins at one commit share calls), at most CONCURRENCY at once,
 * and within a budget of HTTP requests that fails closed. The budget is counted where each
 * request is sent, so the client's retries of a read GitHub didn't answer count too.
 */
class Reader {
  private spent = 0;
  private active = 0;
  private readonly waiting: (() => void)[] = [];
  private readonly memo = new Map<string, Promise<unknown>>();
  private readonly gh: SourceReads;

  constructor(
    gh: GitHubClient | SourceReads,
    private readonly opts: SourceOptions,
    private readonly cache?: SourceCache,
  ) {
    const budget = opts.budget ?? SOURCE_BUDGET;
    const counted = (fetch: FetchLike): FetchLike => (url, init) => {
      // Thrown before sending: the client passes it on as it is, and it isn't retried.
      if (this.spent >= budget) throw new Unchecked(SOURCE_REASONS.budget(budget));
      this.spent++;
      return fetch(url, init);
    };
    // A clone's answers (`clone-source.ts`) are no requests: nothing to count.
    this.gh = "wrapped" in gh ? gh.wrapped(counted) : gh;
  }

  /** `expires`: a repository or a head, which a SourceCache keeps only for HEAD_TTL_MS. */
  private call<T>(key: string, read: () => Promise<T>, notFound: string, expires = false): Promise<T> {
    const known = this.memo.get(key) ?? this.cache?.get(key, expires);
    if (known) {
      this.memo.set(key, known);
      return known as Promise<T>;
    }
    const p = this.limited(read, notFound);
    this.memo.set(key, p);
    this.cache?.put(key, p);
    return p;
  }

  private async limited<T>(read: () => Promise<T>, notFound: string): Promise<T> {
    if (this.active >= CONCURRENCY) await new Promise<void>((go) => this.waiting.push(go));
    this.active++;
    try {
      return await read();
    } catch (err) {
      throw unchecked(err, notFound);
    } finally {
      this.active--;
      this.waiting.shift()?.();
    }
  }

  /** Team mode: refuses a repository the person can't read, asked once a run and never cached. */
  private readable(slug: string): Promise<void> {
    const ask = this.opts.canRead;
    if (!ask) return Promise.resolve();
    const key = `readable ${slug.toLowerCase()}`;
    let p = this.memo.get(key) as Promise<void> | undefined;
    if (!p) {
      p = (async () => {
        let ok: true | string;
        try {
          ok = await ask(slug);
        } catch (err) {
          throw unchecked(err, SOURCE_REASONS.repo);
        }
        if (ok !== true) throw new Refused(ok);
      })();
      this.memo.set(key, p);
    }
    return p;
  }

  repo(slug: string): Promise<RepoInfo> {
    return this.call(`repo ${slug.toLowerCase()}`, () => this.gh.getRepo(slug), SOURCE_REASONS.repo, true);
  }

  head(slug: string, branch: string): Promise<string> {
    return this.call(`head ${slug.toLowerCase()} ${branch}`, () => this.gh.getBranchSha(slug, branch), SOURCE_REASONS.repo, true);
  }

  /** A page of GitHub's record of `branch`'s moves, as it's asked for once the branch is known to be at `head`; null where it isn't given. */
  private moves(slug: string, branch: string, head: string, from: string | null): Promise<Awaited<ReturnType<GitHubClient["listMoves"]>> | null> {
    return this.call(`moves ${slug.toLowerCase()} ${branch} ${head} ${from}`, () => this.gh.listMoves(slug, branch, from), SOURCE_REASONS.history, true).catch(unless(SOURCE_REASONS.history));
  }

  /**
   * The commit `branch`, at `head` now, stood at when `until` came, by GitHub's record of each move of it. Not by the
   * commits' dates: those are whatever their machines said, and one made on another branch has its date long before
   * it's merged. Null where the record doesn't say: over a year ago, or MOVE_PAGES of moves since.
   */
  async stoodAt(slug: string, branch: string, head: string, until: string): Promise<string | null> {
    const end = Date.parse(until);
    if (Date.now() - end > MOVES_KEPT_MS) return null;
    let stood = head;
    let next: string | null = null;
    for (let n = 0; n < MOVE_PAGES; n++) {
      const from: string | null = next;
      const page = await this.moves(slug, branch, head, from);
      if (!page) return null;
      for (const m of page.moves) {
        if (Date.parse(m.timestamp) <= end) return stood;
        stood = m.before;
      }
      next = page.next;
      if (!next) return stood;
    }
    return null;
  }

  /**
   * The day the change to `s` that still stands came onto `branch`, at `head` now: it ended with the file otherwise than the page
   * names it, and so has every day since. By what the branch stood at then, by GitHub's record of its moves, so
   * whatever was merged, undone or pushed over since. Null where that can't be told.
   */
  async changedOn(s: Source, branch: string, head: string): Promise<Day | null> {
    const pinned = (await this.entryAt(s.repo, s.commit, s.path))!;
    const record = await this.days(s.repo, branch, head);
    if (!record) return null;
    const { days, stood } = record;
    // What it stood at before each day is what the day before ended with. The newest month first.
    for (let from = 0; from < days.length; ) {
      const next = days.slice(from, from + (from ? 100 : 30)).filter((d) => !NOWHERE.test(d.before));
      const were = next.length ? await this.call(`entries ${s.repo.toLowerCase()} ${s.path} ${next.map((d) => d.before).join()}`, () => this.gh.entriesAt(s.repo, next.map((d) => d.before), s.path), SOURCE_REASONS.history) : [];
      for (const [i, was] of were.entries()) {
        if (was === undefined) return null; // it isn't there now, and may have had it
        if (was && was.sha === pinned.sha && kindOf(was) === kindOf(pinned)) return { day: next[i]!.day };
      }
      from += from ? 100 : 30;
    }
    // No day ended with it so. On the day it stood at the page's own commit, it was changed again before the end.
    const day = stood.get(s.commit);
    if (day) return { day };
    // Or it had that commit before the record began, and the file has been otherwise since then at least.
    const oldest = days.at(-1)!;
    if (NOWHERE.test(oldest.before)) return null;
    const had = await this.call(`in ${s.repo.toLowerCase()} ${s.commit} ${oldest.before}`, () => this.gh.isIn(s.repo, s.commit, oldest.before), SOURCE_REASONS.history);
    return had ? { day: oldest.day, before: true } : null;
  }

  /**
   * Each day `branch` moved, the newest first, with what it had stood at before that day's first move, and the last day it stood at each
   * commit: from the move that left it at `head`. Null where GitHub doesn't give the record, or it hasn't `head`: it can be behind the branch.
   */
  private async days(slug: string, branch: string, head: string): Promise<{ days: { day: string; before: string }[]; stood: ReadonlyMap<string, string> } | null> {
    const days: { day: string; before: string }[] = [];
    const stood = new Map<string, string>();
    let next: string | null = null;
    for (let n = 0; n < MOVE_PAGES && (!n || next); n++) {
      const page = await this.moves(slug, branch, head, next);
      if (!page) return null;
      // It may have moved since the head was read.
      const at = n ? 0 : page.moves.findIndex((m) => m.after === head);
      if (at < 0) return null;
      for (const m of page.moves.slice(at)) {
        const day = new Date(m.timestamp).toISOString().slice(0, 10);
        if (days.at(-1)?.day === day) days.at(-1)!.before = m.before;
        else days.push({ day, before: m.before });
        if (!stood.has(m.after)) stood.set(m.after, day);
      }
      next = page.next;
    }
    return { days, stood };
  }

  /** Which of `paths`, files of `slug`, its default branch has other than as it stood when `until` came, moved and new ones too; null where GitHub doesn't say. */
  async changedSince(slug: string, paths: readonly string[], until: string): Promise<Set<string> | null> {
    const { default_branch: branch } = await this.repo(slug);
    const head = await this.head(slug, branch);
    // A record that's behind the branch doesn't say what the last push changed.
    if (!(await this.moves(slug, branch, head, null))?.moves.some((m) => m.after === head)) return null;
    const then = await this.stoodAt(slug, branch, head, until);
    if (!then) return null;
    const changed = await Promise.all(paths.map(async (path) => (await this.entryAt(slug, then, path))?.sha !== (await this.entryAt(slug, head, path))?.sha));
    return new Set(paths.filter((_, i) => changed[i]));
  }

  /** The day `commit` was made, where the check read that commit: it's never asked for alone. */
  async dayOf(slug: string, commit: string): Promise<string | undefined> {
    const known = this.memo.get(`commit ${slug.toLowerCase()} ${commit}`) as ReturnType<GitHubClient["getCommit"]> | undefined;
    const at = Date.parse((await known?.catch(() => undefined))?.committer?.date ?? "");
    return Number.isNaN(at) ? undefined : new Date(at).toISOString().slice(0, 10);
  }

  /** The entry at `path` in `commit`, or null where the path holds nothing (a missing name, or a file where a directory should be). */
  async entryAt(slug: string, commit: string, path: string): Promise<GitTreeEntry | null> {
    const key = slug.toLowerCase();
    let tree = (await this.call(`commit ${key} ${commit}`, () => this.gh.getCommit(slug, commit), SOURCE_REASONS.commit)).tree.sha;
    const segments = path.split("/");
    for (const [i, name] of segments.entries()) {
      const t = await this.call(`tree ${key} ${tree}`, () => this.gh.getTree(slug, tree), SOURCE_REASONS.commit);
      if (t.truncated) throw new Unchecked(SOURCE_REASONS.truncated);
      const entry = t.tree.find((e) => e.path === name);
      if (!entry) return null;
      if (i === segments.length - 1) return entry;
      if (entry.type !== "tree") return null;
      tree = entry.sha;
    }
    return null;
  }

  /**
   * The two texts of a source this run found modified: the trees that say so are in the memo, with
   * its blobs' ids. Neither text is kept, here or in the cache: a file is big, and seldom asked for twice.
   * A file of the knowledge repo that was among its pages at the pin had readers of its own then.
   */
  async text(s: SourceReport, head: string): Promise<SourceText> {
    try {
      if (s.own && !outsidePages(s.path, await this.foldersAt(s.repo, s.commit))) return { why: SOURCE_REASONS.wasPage };
      const [before, after] = await Promise.all(
        [s.commit, head].map(async (commit) => {
          const { sha } = (await this.entryAt(s.repo, commit, s.path))!;
          return this.limited(() => this.gh.getBlob(s.repo, sha, TEXT_MAX), SOURCE_REASONS.noText);
        }),
      );
      // A NUL is how git tells a binary file. U+FFFD stands for each byte that isn't UTF-8, so two different texts could
      // read as one here; a file that holds the character itself is refused too, which is rare, and says less than is so.
      if (/[\0\uFFFD]/.test(`${before}${after}`)) return { why: SOURCE_REASONS.binary };
      const [a, b] = [before!, after!].map((t) => t.replace(/\r\n/g, "\n")) as [string, string];
      return a === b ? { why: SOURCE_REASONS.endings } : { before: a, after: b };
    } catch (err) {
      if (err instanceof BlobTooLargeError) return { why: SOURCE_REASONS.big };
      return { why: unchecked(err, SOURCE_REASONS.noText).reason };
    }
  }

  /**
   * The source's repo, and whether it's the knowledge repo (`own`), once a page may name the file: it's in
   * another repository, both ids resolved and differing (a rename keeps the id), or in this one and none of
   * its pages, by this server's config and by the one on GitHub, which may be newer. Throws Unchecked otherwise.
   */
  async allowed({ repo, path }: SourceFile): Promise<{ info: RepoInfo; own: boolean }> {
    const { knowledgeRepo, pageFolders: here = ["."], hides } = this.opts;
    const outside = (folders: readonly string[]) => {
      const why = amongPages(path, folders);
      if (why) throw new Refused(`it's ${why}`);
    };
    if (repo.toLowerCase() === knowledgeRepo?.toLowerCase()) outside(here); // before anything is asked
    await this.readable(repo);
    const knowledge = knowledgeRepo ? early(this.repo(knowledgeRepo)) : null;
    const info = await this.repo(repo);
    if ((await knowledge)?.id !== info.id) return { info, own: false };
    outside(here);
    if (hides?.(path)) throw new Refused(SOURCE_REASONS.hidden);
    outside(await this.foldersAt(repo, await this.head(repo, info.default_branch)));
    return { info, own: true };
  }

  /** Where the knowledge repo's pages are at `commit`, by its config there, and by where a symbolic link on the way leads; nowhere, where it has none. */
  private async foldersAt(slug: string, commit: string): Promise<string[]> {
    const file = await this.entryAt(slug, commit, CONFIG_PATH);
    if (!file) return [];
    const read = (sha: string) => this.call(`blob ${slug.toLowerCase()} ${sha}`, () => this.gh.getBlob(slug, sha, TEXT_MAX), SOURCE_REASONS.config);
    /** `folder`, and what git calls it where it, or a folder above it, is a link: that too can be one, a few times over. */
    const followed = async (folder: string, links = 4): Promise<string[]> => {
      const names = folder.split("/");
      for (const i of names.keys()) {
        const link = await this.entryAt(slug, commit, names.slice(0, i + 1).join("/"));
        if (link?.mode !== "120000") continue;
        const leads = await read(link.sha);
        const to = posix.join(...names.slice(0, i), leads, ...names.slice(i + 1));
        // Up from a name isn't where that name is, if it's a link too: only steps up before any name are read.
        const winds = leads.replace(/^(?:\.{1,2}\/)+/, "").split("/").includes("..");
        if (!links || winds || leads.startsWith("/") || to === ".." || to.startsWith("../")) throw new Refused(SOURCE_REASONS.config);
        return [folder, ...(await followed(to, links - 1))];
      }
      return [folder];
    };
    try {
      return (await Promise.all(pageFolders(parseConfig(await read(file.sha))).map((folder) => followed(folder)))).flat();
    } catch (err) {
      throw err instanceof ConfigError || err instanceof BlobTooLargeError ? new Refused(SOURCE_REASONS.config) : err;
    }
  }
}

/** How far back GitHub's record of a branch's moves goes, short of its year; and how many pages of a hundred are read of it. */
const MOVES_KEPT_MS = 360 * 24 * 60 * 60_000;
const MOVE_PAGES = 20;
/** What a branch is said to have stood at before it was made. */
const NOWHERE = /^0+$/;

/** For a read whose failing for `reason` is an answer (null); any other failure is thrown on. */
const unless = (reason: string) => (err: unknown) => {
  if (err instanceof Unchecked && err.reason === reason) return null;
  throw err;
};

/** Two dots: the direct diff between the two commits, which stays right after a force-push. Empty for a repository with no address. */
const compareUrl = (info: RepoInfo, from: string, to: string) => info.html_url && `${info.html_url}/compare/${from}..${to}`;
const urlOf = (info: RepoInfo, head: string, path: string, kind: "file" | "folder") => info.html_url && `${info.html_url}/${kind === "file" ? "blob" : "tree"}/${head}/${path.split("/").map(encodeURIComponent).join("/")}`;

async function checkOne(reader: Reader, s: Source, knowledgeRepo: string | undefined): Promise<Pick<SourceReport, "outcome" | "confirmed" | "own" | "folder" | "day">> {
  let [confirmed, own] = [false, false];
  const { folder, ...outcome } = await (async (): Promise<SourceOutcome & { folder?: true }> => {
    try {
      const found = await reader.allowed(s);
      [confirmed, own] = [knowledgeRepo !== undefined, found.own];
      return await compare(reader, s, found.info);
    } catch (err) {
      return { state: "unchecked", reason: unchecked(err, SOURCE_REASONS.repo).reason };
    }
  })();
  const day = confirmed ? await reader.dayOf(s.repo, s.commit) : undefined;
  return { outcome, confirmed, ...(own ? { own } : {}), ...(folder ? { folder } : {}), ...(day ? { day } : {}) };
}

/**
 * A read asked for before it's needed, so that two waits are one: an agent's `read` waits for them. It's awaited where
 * it was needed, so what's said is what one read after the other says; until then, a failure isn't an unhandled one.
 */
function early<T>(read: Promise<T>): Promise<T> {
  read.catch(() => {});
  return read;
}

/** The pinned file, or folder, against its repo's head, once a page may name it; a failed read throws. */
async function compare(reader: Reader, s: Source, info: RepoInfo): Promise<SourceOutcome & { folder?: true }> {
  const pin = early(reader.entryAt(s.repo, s.commit, s.path));
  const head = await reader.head(s.repo, info.default_branch);
  const pinned = await pin;
  if (!pinned) return { state: "unchecked", reason: SOURCE_REASONS.absent };
  const kind = kindOf(pinned);
  if (!kind) return { state: "unchecked", reason: SOURCE_REASONS.notFile };
  const now = await reader.entryAt(s.repo, head, s.path);
  const is = now && kindOf(now);
  const folder = kind === "folder" ? FOLDER : {};
  const links = { head, compare_url: compareUrl(info, s.commit, head) };
  // Whatever took a folder's place, the folder is gone.
  if (!now || (kind === "folder" && is !== kind)) return { state: "changed", change: "removed", ...links, file_url: null, ...folder };
  if (is !== kind) return { state: "changed", change: "not a file", ...links, file_url: null };
  // A file's mode change alone (100644 to 100755) is the same content. A folder's id has its files' modes in it, so there it counts.
  if (now.sha === pinned.sha) return { state: "unchanged", ...folder };
  return { state: "changed", change: "modified", ...links, file_url: urlOf(info, head, s.path, kind) || null, ...folder };
}

/** `Promise.all`, but a fault in one is thrown only once the others are done, so `each` has told of them all. */
async function everyOne<T>(all: Promise<T>[]): Promise<T[]> {
  await Promise.allSettled(all);
  return Promise.all(all);
}

/**
 * Each page that names sources, or whose `sources` is malformed, with an outcome per source.
 * Callers pass the pages to report on (already filtered: not deprecated, the team asked for).
 */
export async function checkSources(pages: Page[], gh: GitHubClient | SourceReads, opts: SourceOptions = {}): Promise<PageSourceReport[]> {
  const reader = new Reader(gh, opts, opts.cache);
  const named = pages.filter((p) => p.sources?.length || p.sourcesProblem);
  const reports: PageSourceReport[] = await Promise.all(
    named.map(async (p) => ({
      id: p.id,
      title: p.title,
      path: p.path,
      owner_team: p.owner_team,
      problem: p.sourcesProblem ?? null,
      sources: await everyOne(
        (p.sources ?? []).map(async (s, i) => {
          const report: SourceReport = { ...s, ...(await checkOne(reader, s, opts.knowledgeRepo)) };
          opts.each?.(report, i);
          return report;
        }),
      ),
    })),
  );
  if (opts.texts)
    // Once every source has its outcome, so a file's text never takes a request from saying what changed.
    await Promise.all(
      reports.flatMap((r) => r.sources).map(async (s) => {
        if (s.outcome.state === "changed" && s.outcome.change === "modified") s.text = s.folder ? { why: SOURCE_REASONS.folder } : await reader.text(s, s.outcome.head);
      }),
    );
  if (opts.when)
    await Promise.all(
      reports.flatMap((r) => r.sources).map(async (s) => {
        if (s.outcome.state !== "changed") return;
        const { head } = s.outcome;
        s.changed_on = await reader
          .repo(s.repo)
          .then((info) => reader.changedOn(s, info.default_branch, head))
          .catch((err: unknown) => (unchecked(err, SOURCE_REASONS.history), null)); // a fault here is thrown on
      }),
    );
  return reports;
}

/**
 * What verify may pin: each source that's a regular file, or a folder, on its repo's default branch,
 * to that branch's head. A page must first be allowed to name the file (`Reader.allowed`); until
 * that's so, it's left `confirmed: false`, and callers that answer to an ACL show neither its repo
 * nor its path.
 *
 * One resolver serves a whole run: pages naming the same files share their reads, and the
 * request budget is the run's, not each page's.
 */
export function pinResolver(gh: GitHubClient | SourceReads, opts: SourceOptions = {}): (sources: ToPin[]) => Promise<{ pins: Pin[]; left: PinLeft[] }> {
  const reader = new Reader(gh, opts);
  return async (sources) => {
    const out = await Promise.all(
      sources.map(async (s): Promise<Pin | PinLeft> => {
        const left = (reason: string, confirmed: boolean): PinLeft => ({ repo: s.repo, path: s.path, from: s.commit ?? null, reason, confirmed });
        let info: RepoInfo;
        try {
          ({ info } = await reader.allowed(s));
        } catch (err) {
          if (err instanceof Refused) return left(err.reason, false);
          unchecked(err, SOURCE_REASONS.unconfirmed); // a fault here is thrown on
          return left(SOURCE_REASONS.unconfirmed, false);
        }
        try {
          const head = await reader.head(s.repo, info.default_branch);
          const entry = await reader.entryAt(s.repo, head, s.path);
          const kind = entry && kindOf(entry);
          const folder = kind === "folder" ? FOLDER : {};
          const { repo, path, commit } = s;
          // Its first commit: there's no earlier one to compare with, and nothing it had is gone.
          if (!commit) return kind ? { repo, path, from: null, to: head, ...folder } : left(entry ? SOURCE_REASONS.notFileThere : SOURCE_REASONS.notThere, true);
          const was = await kindAt(reader, { repo, path, commit });
          // Whatever took its place: what the page says is of a folder, as of a file where that's become one.
          if (was === "folder" && kind !== was) return left(SOURCE_REASONS.folderGone, true);
          if (!entry) return left(SOURCE_REASONS.gone, true);
          if (!kind || (was && kind !== was)) return left(SOURCE_REASONS.headNotFile, true);
          return { repo, path, from: commit, to: head, change: await pinChange(reader, { repo, path, commit }, info, head, entry), ...folder };
        } catch (err) {
          return left(unchecked(err, SOURCE_REASONS.repo).reason, true);
        }
      }),
    );
    return { pins: out.filter((x): x is Pin => "to" in x), left: out.filter((x): x is PinLeft => !("to" in x)) };
  };
}

/** What the source was at its pin; null where it was neither a file nor a folder, or that can't be read. */
const kindAt = (reader: Reader, s: Source) =>
  reader.entryAt(s.repo, s.commit, s.path).then(
    (e) => e && kindOf(e),
    (err) => (unchecked(err, SOURCE_REASONS.commit), null),
  );

/**
 * The file or folder at the pin against `now`, its entry at `head`, as `stale` would compare
 * them. A read that fails leaves the change unchecked, with why; the pin still moves.
 */
async function pinChange(reader: Reader, s: Source, info: RepoInfo, head: string, now: GitTreeEntry): Promise<PinChange> {
  try {
    const pinned = await reader.entryAt(s.repo, s.commit, s.path);
    if (!pinned) return { state: "unchecked", reason: SOURCE_REASONS.absent };
    if (!kindOf(pinned)) return { state: "unchecked", reason: SOURCE_REASONS.notFile };
    // A mode change alone is the same content, as for stale.
    if (pinned.sha === now.sha) return { state: "unchanged" };
    return { state: "changed", compare_url: compareUrl(info, s.commit, head) };
  } catch (err) {
    return { state: "unchecked", reason: unchecked(err, SOURCE_REASONS.commit).reason };
  }
}

/** Verify's line for a pin it moved, with what it knows of the file. */
export function pinLine(m: Pin & { page: string }): string {
  if (m.from === null) return `pin   ${m.page}: ${m.repo}/${m.path} at ${m.to.slice(0, 7)} (it had no commit)`;
  const line = `pin   ${m.page}: ${m.repo}/${m.path} ${m.from.slice(0, 7)} -> ${m.to.slice(0, 7)}`;
  const c = m.change;
  if (!c) return line;
  const it = m.folder ? "the folder" : "the file";
  if (c.state === "changed") return `${line}, and ${it} changed: check the page against ${c.compare_url}`;
  if (c.state === "unchanged") return `${line} (${it} is unchanged)`;
  return `${line} (couldn't tell whether ${it} changed: ${c.reason})`;
}

/** A file named on a page, at the commit found for it, and how the default branch's file compares with it now. */
export interface NamedSource extends Source {
  /** The commit is the one its branch stood at on the day asked for: not where GitHub doesn't say, or had no such file then, and it's the newest. */
  stood: boolean;
  /** It's a folder, not a file. */
  folder?: true;
  change: PinChange;
}
/** A file that can't be named, and why. */
export type NotNamed = SourceFile & { why: string };

/**
 * Each file at the commit to name it by: its repository's default branch as it stood at the end of
 * day `asOf` (the page's verified one, YYYY-MM-DD, UTC), so a change since then is reported from the
 * moment it's named. The newest commit where there's no such day (a new page), or GitHub doesn't have
 * the file, or the folder, as it stood on it. The repository must be readable, and the file a regular one, or a folder, on its
 * default branch now, and none of the knowledge repository's pages, nor their folder. `opts.hides` isn't for these: the caller typed
 * them, and a refusal by it would say which path is a hidden page's.
 */
export function nameSources(files: readonly SourceFile[], gh: GitHubClient, opts: SourceOptions, asOf: string | null): Promise<(NamedSource | NotNamed)[]> {
  const reader = new Reader(gh, opts);
  return Promise.all(
    files.map(async ({ repo, path }): Promise<NamedSource | NotNamed> => {
      try {
        const { info } = await reader.allowed({ repo, path });
        const head = await reader.head(repo, info.default_branch);
        const now = await reader.entryAt(repo, head, path);
        if (!now) return { repo, path, why: SOURCE_REASONS.notThere };
        const kind = kindOf(now);
        if (!kind) return { repo, path, why: SOURCE_REASONS.notFileThere };
        const then = asOf === null ? null : await reader.stoodAt(repo, info.default_branch, head, `${asOf}T23:59:59Z`);
        // One pushed over since may be gone; and before a branch was made, it stood at no commit (all zeros).
        const there = then && (await reader.entryAt(repo, then, path).catch(unless(SOURCE_REASONS.commit)));
        const stood = Boolean(there && kindOf(there) === kind);
        const s = { repo, path, commit: stood ? then! : head };
        return { ...s, stood, ...(kind === "folder" ? FOLDER : {}), change: await pinChange(reader, s, info, head, now) };
      } catch (err) {
        return { repo, path, why: unchecked(err, SOURCE_REASONS.repo).reason };
      }
    }),
  );
}

/** Which of `files` may be named to the caller, as `ui_sources` names them: those a page may name (`Reader.allowed`). */
export async function shownSources(files: readonly SourceFile[], gh: GitHubClient, opts: SourceOptions): Promise<boolean[]> {
  const reader = new Reader(gh, opts);
  return Promise.all(
    files.map((f) =>
      reader.allowed(f).then(
        () => opts.knowledgeRepo !== undefined,
        (err) => (unchecked(err, SOURCE_REASONS.repo), false),
      ),
    ),
  );
}

/** `pinResolver` for one page's sources. */
export function resolvePins(sources: Source[], gh: GitHubClient | SourceReads, opts: SourceOptions = {}): Promise<{ pins: Pin[]; left: PinLeft[] }> {
  return pinResolver(gh, opts)(sources);
}

/**
 * `text` as a CommonMark code span that renders it literally: a fence longer than any run of
 * backticks inside, and a space of padding where it starts or ends with a backtick or a space
 * (CommonMark strips one from each side, unless the text is only spaces).
 */
export function codeSpan(text: string): string {
  const longest = Math.max(0, ...[...text.matchAll(/`+/g)].map((m) => m[0].length));
  const fence = "`".repeat(longest + 1);
  const pad = /^ +$/.test(text) || !/^[` ]|[` ]$/.test(text) ? "" : " ";
  return `${fence}${pad}${text}${pad}${fence}`;
}

// The CLI's `stale` and `verify`: a client, and the report as lines and entries.

/**
 * A client for reading sources: the token sent only to github.com's API or to
 * DOCSWORTH_GITHUB_API_URL, as lint sends it (a branch's config mustn't choose where a token
 * goes); or why there's none.
 */
export async function sourcesClient(config: Config, env: NodeJS.ProcessEnv = process.env, root?: string): Promise<{ gh: GitHubClient } | { why: string }> {
  const url = tokenApi(config.github.api_url, env);
  if (!url)
    return {
      why: `the config's github.api_url, ${urlForError(config.github.api_url!)}, isn't github.com's API, and a token goes only there or to DOCSWORTH_GITHUB_API_URL: set DOCSWORTH_GITHUB_API_URL to the config's github.api_url`,
    };
  let found: ResolvedToken | null;
  try {
    found = resolveTokenFrom(env, root); // root's git config may pin the account
  } catch (err) {
    if (err instanceof IdentityError) return { why: err.message };
    throw err;
  }
  if (!found) return { why: "set GITHUB_TOKEN or run `gh auth login`" };
  try {
    // A short timeout: stale shouldn't wait half a minute on a network that isn't there.
    const gh = new GitHubClient(found.token, { baseUrl: url, timeoutMs: 10_000 });
    await checkTokenAccount(found, () => gh); // another account's token isn't the pinned one's
    return { gh };
  } catch (err) {
    return { why: (err as Error).message };
  }
}

/**
 * The sources of `pages`, read with this process's own token, as `stale`, `drafts` and pro's
 * digest read them; and, for stderr, escaped, what wasn't checked and why. With no token every
 * page goes without a report, which says nothing was read of it, never that nothing changed.
 */
export async function readSources(repo: Repo, pages: Page[], { what = "page", texts = false, when = false, env = process.env }: { what?: "page" | "draft"; texts?: boolean; when?: boolean; env?: NodeJS.ProcessEnv } = {}): Promise<{ reports: PageSourceReport[]; notes: string[] }> {
  const named = pages.filter((p) => p.sources?.length || p.sourcesProblem);
  if (!named.length) return { reports: [], notes: [] };
  const client = await sourcesClient(repo.config, env, repo.root);
  const reports = "gh" in client ? await checkSources(named, client.gh, { ...knowledgeOf(repo.root, repo.config), texts, when }) : [];
  const notes = "why" in client ? [`docsworth: ${named.length} ${named.length === 1 ? `${what} names` : `${what}s name`} sources; not checked: ${client.why}`] : uncheckedLines(reports);
  return { reports, notes: notes.map(printable) };
}

/**
 * Which of `paths`, pages of this repository, its default branch has other than as it had them `days` ago; or why that
 * can't be told. Both as GitHub has them, so a clone that's behind changes nothing, nor do line endings. A change undone since is none.
 */
export async function changedLately(repo: Repo, paths: readonly string[], days: number, now: Date, env: NodeJS.ProcessEnv = process.env): Promise<{ changed: ReadonlySet<string> } | { why: string }> {
  const slug = repo.config.github.repo;
  if (!paths.length) return { changed: new Set() };
  if (!slug) return { why: "there's no GitHub repository to ask" };
  const client = await sourcesClient(repo.config, env, repo.root);
  return "why" in client ? client : changedIn(client.gh, slug, paths, days, now);
}

/** The same of `slug`, as `gh` reads it. */
export async function changedIn(gh: GitHubClient, slug: string, paths: readonly string[], days: number, now: Date): Promise<{ changed: ReadonlySet<string> } | { why: string }> {
  try {
    const changed = await new Reader(gh, {}).changedSince(slug, paths, `${formatDate(subtractDuration(utcToday(now), { n: days, unit: "d" }))}T23:59:59Z`);
    return changed ? { changed } : { why: "GitHub doesn't give the default branch as it was then" };
  } catch (err) {
    return { why: unchecked(err, SOURCE_REASONS.repo).reason };
  }
}

export interface ChangedSource extends Source {
  folder?: true;
  change: "modified" | "removed" | "not a file";
  head: string;
  compare_url: string;
  file_url: string | null;
  /** `stale --diff`: the lines that changed (`sourceDiff`). */
  diff?: string[];
  /** Where it was asked for: the day the change came onto the default branch; null where GitHub doesn't say. */
  changed_on?: Day | null;
}

/** The most lines of one file's change that are given, and the most of one line. */
const DIFF_LINES = 200;
const DIFF_WIDTH = 500;
const MARK = { add: "+ ", del: "- ", same: "  ", fold: "\u22ef " } as const;

/**
 * A modified file's changed lines, each marked, or in their place why they aren't given. They're
 * the file's text, as it is: whoever prints them escapes them.
 */
export function sourceDiff(text: SourceText): string[] {
  if ("why" in text) return [`(${text.why})`];
  const lines = lineDiff(text.before, text.after);
  if (!lines) return ["(too much of it changed to show line by line)"];
  const shown = lines.slice(0, DIFF_LINES).map((l) => `${MARK[l.kind]}${l.text.length > DIFF_WIDTH ? `${l.text.slice(0, DIFF_WIDTH)}\u2026` : l.text}`);
  return lines.length > DIFF_LINES ? [...shown, `(and ${lines.length - DIFF_LINES} more lines)`] : shown;
}

/** A page with a changed source, as `stale --json` lists it after the SLA entries. */
export interface StaleSourceEntry {
  id: string;
  title: string;
  path: string;
  owner_team: string;
  status: Page["status"];
  reason: "source_changed";
  due: string | null;
  detail: string;
  sources: ChangedSource[];
  /** Where it was asked for: how long the page has waited, since the first of these changes GitHub gives a day for, or its verification where that's later; null where it gives none. */
  waiting?: Waiting | null;
}

/** A page's sources that changed since their pins, as `stale` lists them. */
export const changedOf = (r: PageSourceReport): ChangedSource[] =>
  r.sources.flatMap((s) => (s.outcome.state === "changed" ? [{ repo: s.repo, path: s.path, commit: s.commit, ...(s.folder ? FOLDER : {}), change: s.outcome.change, head: s.outcome.head, compare_url: s.outcome.compare_url, file_url: s.outcome.file_url, ...(s.text ? { diff: sourceDiff(s.text) } : {}), ...(s.changed_on === undefined ? {} : { changed_on: s.changed_on }) }] : []));

const said = (c: ChangedSource) => `${c.repo}/${c.path} ${c.change === "modified" ? "changed" : c.change} since ${c.commit.slice(0, 7)}`;

export function staleSourceEntries(reports: PageSourceReport[], repo: Repo, now: Date): StaleSourceEntry[] {
  return reports.flatMap((r) => {
    const changed = changedOf(r);
    const page = repo.byPath.get(r.path);
    if (!changed.length || !page) return [];
    const waited = sourceWait(r, page, now);
    return [{ id: r.id, title: r.title, path: r.path, owner_team: r.owner_team, status: page.status, reason: "source_changed" as const, due: pageStatus(page, repo, now).sla.due, detail: changed.map(said).join("; "), sources: changed, ...(waited === undefined ? {} : { waiting: waited }) }];
  });
}

/**
 * How long `page` has waited since its first source changed; null where GitHub says of none when that was, undefined where it wasn't
 * asked. Where it doesn't say of one, or only that it was before a day, the page can have waited longer than the rest say.
 */
export function sourceWait(r: PageSourceReport, page: Page, now: Date): Waiting | null | undefined {
  const asked = r.sources.filter((s) => s.outcome.state === "changed" && s.changed_on !== undefined);
  if (!asked.length) return undefined;
  const waits = asked.map((s) => s.changed_on && waiting(s.changed_on, page, now));
  const known = waits.filter((w) => w !== null && w !== undefined).sort((a, b) => b.days - a.days)[0];
  if (!known) return null;
  // Since it was verified is as long as any of them can have waited. (A draft hasn't been.)
  const longer = !(page.status === "canonical" && known.since === page.last_verified.trim()) && waits.some((w) => !w || w.before);
  return { since: known.since, days: known.days, ...(longer ? { before: true as const } : {}) };
}

/** One stdout line per changed source, as `stale` prints its SLA lines, with when that was, where it was asked for (`now`); under it, what changed, where that was read. */
export function changedSourceLines(reports: PageSourceReport[], now = new Date()): string[] {
  const when = (on: Day | null | undefined) => (on === undefined ? "" : ` (${sinceWhen(on && ago(on, now))})`);
  return reports.flatMap((r) =>
    changedOf(r).flatMap((c) => [`${"source".padEnd(10)} ${r.id.padEnd(30)} @${r.owner_team.padEnd(10)} ${said(c)}${when(c.changed_on)}: ${c.compare_url}`, ...(c.diff ?? []).map((l) => `    ${l.replace(/\t/g, "    ")}`)]),
  );
}

/** What wasn't checked, for stderr: each reason with its count, then each malformed field by page. */
function uncheckedLines(reports: PageSourceReport[]): string[] {
  const reasons = new Map<string, number>();
  for (const r of reports) for (const s of r.sources) if (s.outcome.state === "unchecked") reasons.set(s.outcome.reason, (reasons.get(s.outcome.reason) ?? 0) + 1);
  const problems = reports.filter((r) => r.problem).map((r) => `\`sources\` isn't valid (${r.path}): ${r.problem}`);
  const total = [...reasons.values()].reduce((a, b) => a + b, 0) + problems.length;
  if (!total) return [];
  return [`docsworth: ${total} ${total === 1 ? "source" : "sources"} not checked:`, ...[...reasons].map(([why, n]) => `docsworth:   ${n} ${why}`), ...problems.map((p) => `docsworth:   1 ${p}`)];
}
