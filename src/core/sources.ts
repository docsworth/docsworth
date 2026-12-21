import type { Config } from "./config.js";
import { pageStatus } from "./gate.js";
import { GitHubClient, GitHubError, type GitTreeEntry, type RepoInfo } from "./github.js";
import { checkTokenAccount, IdentityError, type ResolvedToken, resolveTokenFrom } from "./identity.js";
import type { Page, Repo } from "./repo.js";
import type { Source } from "./schema.js";
import { tokenApi, urlForError } from "./url.js";

// Page sources (docs/format-spec.md, "Sources"): the files a page describes, in other
// repositories, each pinned to the commit the page was verified against. The check compares
// the entry at the pin with the entry at the repo's default branch, by walking git trees: the
// contents API follows symbolic links, so it can't say which object sits at a path. Report
// only: nothing here decides what is served or cited.
//
// Three outcomes, never read as one another: unchanged, changed, and unchecked (with why). A
// read that fails is unchecked, so "GitHub didn't answer" can't pass as "nothing changed".

/** HTTP requests one run may make, retries included, before the rest are unchecked; a page names at most 20 sources. */
export const SOURCE_BUDGET = 1000;
const CONCURRENCY = 8;

export interface SourceOptions {
  /** The knowledge repo (`github.repo`): refused as a source, by slug and by id. */
  knowledgeRepo?: string;
  budget?: number;
  /** Reads kept across runs, for one caller (`docsworth serve`'s, per login). */
  cache?: SourceCache;
  /**
   * Team mode: whether the person may read a repository (true, or why not), asked before
   * anything of it is read, the memo and the cache included: the server's token can read more
   * than the person, and a cache another person warmed would otherwise answer for them.
   */
  canRead?: (repo: string) => Promise<true | string>;
}

/** How long a repository and its head are kept in a SourceCache; commits and trees never change. */
export const HEAD_TTL_MS = 5 * 60_000;
const CACHE_KEPT = 5000;

/**
 * Successful reads kept across runs, for one caller only: what a token can read is that token's.
 * A commit or a tree is kept until there are too many; a repository and its default branch's
 * head for HEAD_TTL_MS. A read that fails isn't kept.
 */
export class SourceCache {
  private readonly kept = new Map<string, { at: number; read: Promise<unknown> }>();
  constructor(private readonly now: () => number = () => Date.now()) {}

  get(key: string, expires: boolean): Promise<unknown> | undefined {
    const k = this.kept.get(key);
    if (!k) return undefined;
    if (expires && this.now() - k.at >= HEAD_TTL_MS) {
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
  | { state: "changed"; change: "modified" | "removed" | "not a file"; head: string; compare_url: string; file_url: string | null }
  | { state: "unchecked"; reason: string };

export interface SourceReport extends Source {
  outcome: SourceOutcome;
  /**
   * Its repository resolved as another one than the knowledge repo, by id, with the knowledge
   * repo given: only then may a view answering to an ACL show its repository and path.
   */
  confirmed: boolean;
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
  from: string;
  to: string;
  /** Set by `pinResolver`. */
  change?: PinChange;
}

/** A source whose pin stays. `confirmed`: its repo resolved, and isn't the knowledge repo, so its repo and path may be shown. */
export interface PinLeft {
  repo: string;
  path: string;
  from: string;
  reason: string;
  confirmed: boolean;
}

export const SOURCE_REASONS = {
  repo: "GitHub doesn't show this repository to your token: it doesn't exist, or the token can't read it",
  sso: "the token isn't authorized for this organization's SAML single sign-on",
  commit: "the pinned commit isn't in the repository",
  absent: "the file isn't at the pinned commit",
  notFile: "it isn't a regular file at the pinned commit (a directory, symbolic link or submodule)",
  truncated: "a directory on its path is too big for GitHub to list",
  noAnswer: "GitHub didn't answer (a rate limit, a server error or the network)",
  budget: (n: number) => `the request budget for this run (${n}) is spent`,
  knowledge: "this is the knowledge repository itself",
  unconfirmed: "a source whose repository couldn't be confirmed as another repository",
  gone: "the file is gone from the default branch: remove or replace this source",
  headNotFile: "it isn't a regular file on the default branch: remove or replace this source",
} as const;

/** A read that couldn't be made, and why: the source is unchecked, never changed or unchanged. */
class Unchecked extends Error {
  constructor(readonly reason: string) {
    super(reason);
  }
}

/** A repository the person can't read, by the server's account's answer (team mode). */
class Refused extends Unchecked {}

const REGULAR = (e: GitTreeEntry) => e.mode === "100644" || e.mode === "100755";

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
  private readonly gh: GitHubClient;

  constructor(
    gh: GitHubClient,
    budget: number,
    private readonly cache?: SourceCache,
    private readonly canRead?: (repo: string) => Promise<true | string>,
  ) {
    this.gh = gh.wrapped((fetch) => (url, init) => {
      // Thrown before sending: the client passes it on as it is, and it isn't retried.
      if (this.spent >= budget) throw new Unchecked(SOURCE_REASONS.budget(budget));
      this.spent++;
      return fetch(url, init);
    });
  }

  /** `expires`: a repository or a head, which a SourceCache keeps only for HEAD_TTL_MS. */
  private call<T>(key: string, read: () => Promise<T>, notFound: string, expires = false): Promise<T> {
    const known = this.memo.get(key) ?? this.cache?.get(key, expires);
    if (known) {
      this.memo.set(key, known);
      return known as Promise<T>;
    }
    const p = (async () => {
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
    })();
    this.memo.set(key, p);
    this.cache?.put(key, p);
    return p;
  }

  /** Team mode: refuses a repository the person can't read, asked once a run and never cached. */
  private readable(slug: string): Promise<void> {
    if (!this.canRead) return Promise.resolve();
    const key = `readable ${slug.toLowerCase()}`;
    let p = this.memo.get(key) as Promise<void> | undefined;
    if (!p) {
      const ask = this.canRead;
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
   * The source's repo, once it's confirmed as another repository than the knowledge repo:
   * both ids resolved and differ (a rename keeps the id). Throws Unchecked otherwise.
   */
  async other(source: Source, knowledgeRepo: string | undefined): Promise<RepoInfo> {
    if (knowledgeRepo && source.repo.toLowerCase() === knowledgeRepo.toLowerCase()) throw new Unchecked(SOURCE_REASONS.knowledge);
    await this.readable(source.repo);
    const info = await this.repo(source.repo);
    if (knowledgeRepo && (await this.repo(knowledgeRepo)).id === info.id) throw new Unchecked(SOURCE_REASONS.knowledge);
    return info;
  }
}

const fileUrl = (info: RepoInfo, head: string, path: string) => `${info.html_url}/blob/${head}/${path.split("/").map(encodeURIComponent).join("/")}`;

async function checkOne(reader: Reader, s: Source, knowledgeRepo: string | undefined): Promise<{ outcome: SourceOutcome; confirmed: boolean }> {
  let confirmed = false;
  const outcome = await (async (): Promise<SourceOutcome> => {
    try {
      const info = await reader.other(s, knowledgeRepo);
      confirmed = knowledgeRepo !== undefined;
      return await compare(reader, s, info);
    } catch (err) {
      return { state: "unchecked", reason: unchecked(err, SOURCE_REASONS.repo).reason };
    }
  })();
  return { outcome, confirmed };
}

/** The pinned file against its repo's head, once the repo is confirmed; a failed read throws. */
async function compare(reader: Reader, s: Source, info: RepoInfo): Promise<SourceOutcome> {
  const head = await reader.head(s.repo, info.default_branch);
  const pinned = await reader.entryAt(s.repo, s.commit, s.path);
  if (!pinned) return { state: "unchecked", reason: SOURCE_REASONS.absent };
  if (!REGULAR(pinned)) return { state: "unchecked", reason: SOURCE_REASONS.notFile };
  const now = await reader.entryAt(s.repo, head, s.path);
  // Two dots: the direct diff between the two commits, which stays right after a force-push.
  const links = { head, compare_url: `${info.html_url}/compare/${s.commit}..${head}` };
  if (!now) return { state: "changed", change: "removed", ...links, file_url: null };
  if (!REGULAR(now)) return { state: "changed", change: "not a file", ...links, file_url: null };
  // A mode change alone (100644 to 100755) is the same content.
  if (now.sha === pinned.sha) return { state: "unchanged" };
  return { state: "changed", change: "modified", ...links, file_url: fileUrl(info, head, s.path) };
}

/**
 * Each page that names sources, or whose `sources` is malformed, with an outcome per source.
 * Callers pass the pages to report on (already filtered: not deprecated, the team asked for).
 */
export async function checkSources(pages: Page[], gh: GitHubClient, opts: SourceOptions = {}): Promise<PageSourceReport[]> {
  const reader = new Reader(gh, opts.budget ?? SOURCE_BUDGET, opts.cache, opts.canRead);
  const named = pages.filter((p) => p.sources?.length || p.sourcesProblem);
  return Promise.all(
    named.map(async (p) => ({
      id: p.id,
      title: p.title,
      path: p.path,
      owner_team: p.owner_team,
      problem: p.sourcesProblem ?? null,
      sources: await Promise.all((p.sources ?? []).map(async (s) => ({ ...s, ...(await checkOne(reader, s, opts.knowledgeRepo)) }))),
    })),
  );
}

/**
 * What verify may pin: each source whose file is a regular file on its repo's default branch,
 * to that branch's head. A source's repo must first be confirmed as another repository than
 * the knowledge repo; until it is, it's left `confirmed: false`, and callers that answer to an
 * ACL show neither its repo nor its path.
 *
 * One resolver serves a whole run: pages naming the same files share their reads, and the
 * request budget is the run's, not each page's.
 */
export function pinResolver(gh: GitHubClient, opts: SourceOptions = {}): (sources: Source[]) => Promise<{ pins: Pin[]; left: PinLeft[] }> {
  const reader = new Reader(gh, opts.budget ?? SOURCE_BUDGET, undefined, opts.canRead);
  return async (sources) => {
    const out = await Promise.all(
      sources.map(async (s): Promise<Pin | PinLeft> => {
        const left = (reason: string, confirmed: boolean): PinLeft => ({ repo: s.repo, path: s.path, from: s.commit, reason, confirmed });
        let info: RepoInfo;
        try {
          info = await reader.other(s, opts.knowledgeRepo);
        } catch (err) {
          // A repository the person can't read (team mode) says so, as the knowledge repo does.
          if (err instanceof Refused) return left(err.reason, false);
          const reason = unchecked(err, SOURCE_REASONS.unconfirmed).reason;
          return left(reason === SOURCE_REASONS.knowledge ? reason : SOURCE_REASONS.unconfirmed, false);
        }
        try {
          const head = await reader.head(s.repo, info.default_branch);
          const entry = await reader.entryAt(s.repo, head, s.path);
          if (!entry) return left(SOURCE_REASONS.gone, true);
          if (!REGULAR(entry)) return left(SOURCE_REASONS.headNotFile, true);
          return { repo: s.repo, path: s.path, from: s.commit, to: head, change: await pinChange(reader, s, info, head, entry) };
        } catch (err) {
          return left(unchecked(err, SOURCE_REASONS.repo).reason, true);
        }
      }),
    );
    return { pins: out.filter((x): x is Pin => "to" in x), left: out.filter((x): x is PinLeft => !("to" in x)) };
  };
}

/**
 * The file at the pin against `now`, its regular-file entry at `head`, as `stale` would compare
 * them. A read that fails leaves the change unchecked, with why; the pin still moves.
 */
async function pinChange(reader: Reader, s: Source, info: RepoInfo, head: string, now: GitTreeEntry): Promise<PinChange> {
  try {
    const pinned = await reader.entryAt(s.repo, s.commit, s.path);
    if (!pinned) return { state: "unchecked", reason: SOURCE_REASONS.absent };
    if (!REGULAR(pinned)) return { state: "unchecked", reason: SOURCE_REASONS.notFile };
    // A mode change alone is the same content, as for stale.
    if (pinned.sha === now.sha) return { state: "unchanged" };
    return { state: "changed", compare_url: `${info.html_url}/compare/${s.commit}..${head}` };
  } catch (err) {
    return { state: "unchecked", reason: unchecked(err, SOURCE_REASONS.commit).reason };
  }
}

/** Verify's line for a pin it moved, with what it knows of the file. */
export function pinLine(m: Pin & { page: string }): string {
  const line = `pin   ${m.page}: ${m.repo}/${m.path} ${m.from.slice(0, 7)} -> ${m.to.slice(0, 7)}`;
  const c = m.change;
  if (!c) return line;
  if (c.state === "changed") return `${line}, and the file changed: check the page against ${c.compare_url}`;
  if (c.state === "unchanged") return `${line} (the file is unchanged)`;
  return `${line} (couldn't tell whether the file changed: ${c.reason})`;
}

/** `pinResolver` for one page's sources. */
export function resolvePins(sources: Source[], gh: GitHubClient, opts: SourceOptions = {}): Promise<{ pins: Pin[]; left: PinLeft[] }> {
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

export interface ChangedSource extends Source {
  change: "modified" | "removed" | "not a file";
  head: string;
  compare_url: string;
  file_url: string | null;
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
}

/** A page's sources that changed since their pins, as `stale` lists them. */
export const changedOf = (r: PageSourceReport): ChangedSource[] =>
  r.sources.flatMap((s) => (s.outcome.state === "changed" ? [{ repo: s.repo, path: s.path, commit: s.commit, change: s.outcome.change, head: s.outcome.head, compare_url: s.outcome.compare_url, file_url: s.outcome.file_url }] : []));

const said = (c: ChangedSource) => `${c.repo}/${c.path} ${c.change === "modified" ? "changed" : c.change} since ${c.commit.slice(0, 7)}`;

export function staleSourceEntries(reports: PageSourceReport[], repo: Repo, now: Date): StaleSourceEntry[] {
  return reports.flatMap((r) => {
    const changed = changedOf(r);
    const page = repo.byPath.get(r.path);
    if (!changed.length || !page) return [];
    return [{ id: r.id, title: r.title, path: r.path, owner_team: r.owner_team, status: page.status, reason: "source_changed" as const, due: pageStatus(page, repo, now).sla.due, detail: changed.map(said).join("; "), sources: changed }];
  });
}

/** One stdout line per changed source, as `stale` prints its SLA lines. */
export function changedSourceLines(reports: PageSourceReport[]): string[] {
  return reports.flatMap((r) => changedOf(r).map((c) => `${"source".padEnd(10)} ${r.id.padEnd(30)} @${r.owner_team.padEnd(10)} ${said(c)}: ${c.compare_url}`));
}

/** What wasn't checked, for stderr: each reason with its count, then each malformed field by page. */
export function uncheckedLines(reports: PageSourceReport[]): string[] {
  const reasons = new Map<string, number>();
  for (const r of reports) for (const s of r.sources) if (s.outcome.state === "unchecked") reasons.set(s.outcome.reason, (reasons.get(s.outcome.reason) ?? 0) + 1);
  const problems = reports.filter((r) => r.problem).map((r) => `\`sources\` isn't valid (${r.path}): ${r.problem}`);
  const total = [...reasons.values()].reduce((a, b) => a + b, 0) + problems.length;
  if (!total) return [];
  return [`docsworth: ${total} ${total === 1 ? "source" : "sources"} not checked:`, ...[...reasons].map(([why, n]) => `docsworth:   ${n} ${why}`), ...problems.map((p) => `docsworth:   1 ${p}`)];
}
