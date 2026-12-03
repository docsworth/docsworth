import { spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { appendFileSync, mkdirSync, statSync } from "node:fs";
import { dirname, join, posix } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { Worker } from "node:worker_threads";
import { canSee, type Identity, redactLinks, RESTRICTED, visibleMirror, visiblePages } from "./acl.js";
import { stateDir } from "./audit-log.js";
import { type MirrorPage, redactHiddenLinks, redactMirror, servedMirror, stillOwned } from "./mirror-view.js";
import { CODEOWNERS_LOCATIONS } from "./codeowners.js";
import { CONFIG_PATH, loadConfig } from "./config.js";
import { formatDate, utcToday } from "./duration.js";
import { pageStatus } from "./gate.js";
import { polishChanges, polishSummary } from "./polish.js";
import { MIRRORED_NOTE, NOT_CITABLE_NOTE, WITHHELD_BY_POLICY_NOTE, WITHHELD_NOTE } from "./mcp/text.js";
import { buildNewPage, NEW_PAGE_PREFIX, type NewPageType, slugify } from "./new-page.js";
import { type Policy, toolRefusal } from "./policy.js";
import { WRITE_TOOLS } from "./tool-registry.js";
import { BlobTooLargeError, type GitHubClient, GitHubError, type PullDetail } from "./github.js";
import { EXTERNAL, linkPath, pageLinks } from "./links.js";
import { extractHeadings, extractLinks, isPage, loadRepo, type Page, pagesStamp, parsePage, type Repo, resolveLink } from "./repo.js";
import { ACL_INTERNAL, PAGE_TYPES, type PageType } from "./schema.js";
import { frontmatterSpan, splitFrontmatter } from "./frontmatter.js";
import { plainText, SearchIndex, snippet } from "./search.js";
import { listStale, type StaleEntry } from "./stale.js";
import { applyEdits, assertProtectedFieldsUnchanged, checkFields, DOCSWORTH_BRANCH, type Edit, EMPTY_CHANGE, type FieldChanges, isOneLine, openPagePr, replaceBody, setFields, setLastVerified, WriteError } from "./writes.js";

export type ToolErrorCode = "not_found" | "forbidden" | "invalid" | "unavailable";

/** A Docsworth PR touches one page; a few more is someone's push, and still checked file by file. */
const MAX_PR_FILES = 20;
/** No page is near this; a head blob past it is refused unread. */
const MAX_PAGE_BYTES = 1024 * 1024;

/** One page a PR touches, as `check_pr` shows it. */
export interface PrPage {
  id: string;
  title: string;
  path: string;
  owner_team: string;
  change: "added" | "modified";
  /** The page is on the default branch as loaded here, so id, title and owner came from it, not the head. */
  on_default: boolean;
}

export interface CheckPrResult {
  pr_number: number;
  pr_url: string;
  kind: "propose" | "verify" | "draft";
  state: "open" | "merged" | "closed";
  draft: boolean;
  merged_at: string | null;
  closed_at: string | null;
  updated_at: string;
  reviews: { approved: number; changes_requested: number };
  pages: PrPage[];
  note: string;
}
const count = (text: string, needle: string) => text.split(needle).length - 1;

/**
 * openPagePr, with a change that leaves the file as it is said as `invalid`: it's the caller's
 * change, and as a bare WriteError it reached MCP clients as an internal error.
 */
const openPr = (gh: GitHubClient, req: Parameters<typeof openPagePr>[1]) =>
  openPagePr(gh, req).catch((err: unknown) => {
    throw err instanceof WriteError && err.message === EMPTY_CHANGE ? new ToolError("invalid", EMPTY_CHANGE) : err;
  });

export class ToolError extends Error {
  constructor(
    readonly code: ToolErrorCode,
    message: string,
  ) {
    super(message);
  }
}

/** What the service needs from identity resolution (IdentityProvider, or a test fake). */
export interface IdentitySource {
  get(): Promise<Identity>;
  fresh(): Promise<Identity>;
  readonly github: GitHubClient | null;
}

export interface PageSummary {
  id: string;
  title: string;
  path: string;
  type: PageType;
  status: Page["status"];
  owner_team: string;
  last_verified: string;
  due: string | null;
  sla_state: string;
  citable: boolean;
}

/**
 * A repo page as `read` shows it. `content` is there only for a citable page, or when the
 * caller asked with `include_stale` and the policy allows it; otherwise `note` says why it isn't.
 */
export interface ReadPage extends PageSummary {
  review_every: string;
  acl: string;
  supersedes: string[];
  applies_to: string[];
  flags: string[];
  gate_reason?: string;
  content?: string;
  note?: string;
}

export interface SearchResult extends PageSummary {
  snippet: string;
  score: number;
  /** Present only with include_stale: why this page is not citable. */
  gate?: string;
}
/** A mirrored wiki page that matched: context for the agent, never a citation. */
export interface MirroredHit {
  id: string;
  title: string;
  source: string;
  source_url: string;
  owner_team: string | null;
  last_edited: string;
  citable: false;
  snippet: string;
}
export interface Excluded {
  id: string;
  title: string;
  owner_team: string;
  reason: string;
}

/**
 * The six knowledge tools as plain functions. The MCP server is a thin wrapper, and the
 * ACL matrix test exercises this class directly, so there is one code path to audit.
 *
 * Invariant: every page a method touches comes from `visiblePages(repo, identity)`.
 * Unknown ids and ids the caller cannot see raise the same not_found error.
 */
/**
 * How often, at most, a call of a watching loader stats every page, to find a change its watcher
 * didn't report. On macOS a watcher misses changes, and nothing says so. A new watch stream
 * starts when fseventsd gets to it, and a change before then is never reported (3 of 20 writes
 * right after a restart, on a quiet machine; with fseventsd busy, first reports came 1.3 to 89 s
 * after the watch began). And when fseventsd or the kernel drops events, FSEvents says so with a
 * flag that libuv's watcher skips: with fseventsd busy, 4 of 20 writes to a watched directory
 * whose stream had already reported weren't reported in 150 s (2026-12-02). Stats of 3,000
 * pages took 25 to 90 ms on a loaded machine; of a few hundred, a few.
 */
export const WATCH_SWEEP_MS = 5000;

/**
 * The file watcher, in a worker thread of its own. On macOS, Node closes a watch's FSEvents
 * stream by waiting, on the thread that closes it, for the stream's own thread, which waits on
 * fseventsd (for a stream still starting, until it has started). With fseventsd busy, one close
 * held the event loop 24 s (2026-12-02): every tab of `docsworth serve` waited, at Ctrl-C and
 * when the config moved the knowledge root, and a client that stops `docsworth mcp` two seconds
 * after closing its input lost the audit log's server_stop. A worker's close holds only the
 * worker.
 */
const WATCHER = `
const { parentPort, workerData } = require("node:worker_threads");
require("node:fs").watch(workerData, { recursive: true }, () => parentPort.postMessage(null));
`;

/** A draft_page body's limit, and how many fresh names it tries before giving up. */
export const DRAFT_MAX_CHARS = 512 * 1024;
export const DRAFT_NAME_ATTEMPTS = 3;

/** At most this many mirrored pages per search: context, not a second result list. */
export const MIRROR_LIMIT = 3;

/** Stand-in identity for policy checks that don't depend on who is asking. */
const LOCAL_IDENTITY_FOR_POLICY: Identity = { mode: "local", login: null, teams: new Set(), repoAccess: true, canWrite: false };

// Where a mirrored page is read from when its links are resolved: outside the knowledge root.
const MIRROR_ORIGIN = ".knowledge/mirror";

type MirrorView = { pages: MirrorPage[]; origin: MirrorPage[]; hidden: MirrorPage[]; index: SearchIndex };
/**
 * Who sees what: repo access and teams, as `canSee` reads them (as given, not lowercased), so
 * two identities with the same key see the same pages and can share what's cached for one.
 */
const audience = (who: Identity) => `${who.repoAccess}|${[...who.teams].sort().join(",")}`;
type Snapshot = { commit: string | null; dirty: boolean | null; content_sha256: string };

/**
 * One load of the repo: the pages, their search index and the served mirror. Never changed
 * after it is built, except three caches filled on first use: the mirror's views and the
 * titles as shown (each per audience), and the snapshot. A reload builds a new one, so a call
 * that took this one keeps a consistent view.
 */
interface Loaded {
  readonly repo: Repo;
  readonly index: SearchIndex;
  readonly mirror: MirrorPage[];
  /** Keyed by audience (repo access and teams), so services with any identity can share it. */
  readonly mirrorViews: Map<string, MirrorView>;
  /** Each page's title as an audience is shown it, by the same key: a listing names them all. */
  readonly titles: Map<string, WeakMap<Page, string>>;
  /** mtimes of the non-page inputs (config, CODEOWNERS) it was built from. */
  readonly inputs: string;
  /** The pages' stamp (pagesStamp), taken before they were read. */
  readonly pages: string;
  snap: Snapshot | null;
}

/**
 * Loads the repo and keeps it until something changes, for one service or, in `docsworth
 * serve`, for every session's service: one copy of the pages and their index however many
 * tabs are open (a 3,000-page repo took about 50 MB per copy). It owns the one file watcher.
 * What belongs to a session (its taint, its cached default branch) stays on the service.
 */
export class RepoLoader {
  private loaded: Loaded | null = null;
  private dirty = false;
  /** watch() was asked for, and close() hasn't stopped it. */
  private watching = false;
  private watcher: Worker | null = null;
  /** The watcher has reported a change since it started. */
  private reported = false;
  /** When a call last compared the pages' stamp with the load's (Date.now()). */
  private swept = 0;
  /** A lost watcher is started again no sooner than this (Date.now()). */
  private retryAt = 0;
  /** The directory being watched, or to be once it exists (tests read it). */
  watchedDir: string | null = null;
  /** How many times the repo was loaded (tests). */
  loads = 0;
  /** Called after each load: serve moves its idle sessions onto it, so no old load is kept. */
  onLoad: (() => void) | null = null;

  constructor(private readonly root: string) {}

  /** The current load: the same object until a change is seen, then a new one, built once. */
  current(): Loaded {
    if (!this.loaded || this.dirty || this.inputsStamp(this.loaded.repo) !== this.loaded.inputs || this.missed(this.loaded)) this.load();
    // Nothing watching: a knowledge root the config named before it existed, tried again on every
    // call, or a watcher lost, tried again WATCH_SWEEP_MS later (the sweep stands in meanwhile), so a
    // watch that keeps failing doesn't start a worker on every call. Watching again, it loads only
    // if a page changed while nothing watched (the root appeared, say).
    if (this.watching && !this.watcher && Date.now() >= this.retryAt) {
      const loaded = this.loaded!;
      this.follow(loaded.repo);
      if (this.watcher && pagesStamp(this.root, loaded.repo.config) !== loaded.pages) this.load();
    }
    return this.loaded!;
  }

  /** The newest load, without looking for changes. */
  latest(): Loaded | null {
    return this.loaded;
  }

  /** Has a change been seen that the next call will load (tests). */
  get pending(): boolean {
    return this.dirty;
  }

  /** Has the watcher reported a change since it started, so its stream is running (tests). */
  get live(): boolean {
    return this.reported;
  }

  /** While watching, at most every WATCH_SWEEP_MS: has a page changed that the watcher missed? */
  private missed(loaded: Loaded): boolean {
    if (!this.watching || Date.now() - this.swept < WATCH_SWEEP_MS) return false;
    this.swept = Date.now();
    return pagesStamp(this.root, loaded.repo.config) !== loaded.pages;
  }

  private load(): void {
    // Stamped before the pages are read, so a page written while they are read differs from it.
    const config = loadConfig(this.root);
    const pages = pagesStamp(this.root, config);
    this.swept = Date.now();
    const repo = loadRepo(this.root, config);
    // Index bodies with links to non-internal pages already redacted, so a team page's
    // title in a public page's link text can't surface through ranking or snippets.
    const publicView: Identity = { mode: "local", login: null, teams: new Set(), repoAccess: true, canWrite: false };
    const mirror = repo.config.mirror.serve ? servedMirror(this.root, repo.config.mirror.out_dir) : [];
    // Links to mirrored pages outside the public view are redacted from the index too.
    const teamMirror = mirror.filter((m) => !canSee(m, publicView));
    const index = new SearchIndex(
      repo.pages.map((p) => {
        const redact = (text: string) => redactHiddenLinks(redactLinks(text, p.path, repo, publicView), teamMirror, RESTRICTED);
        const body = redact(p.body);
        // The title, the description and the headings as the body: a link in them to a hidden
        // page ranks nothing. The headings are read from the redacted body.
        return { title: redact(p.title), headings: extractHeadings(body), description: p.description && redact(p.description), body, keywords: [p.id, ...(p.applies_to ?? [])] };
      }),
    );
    // The snapshot is recomputed on first use, so it always names what is being served.
    this.loaded = { repo, index, mirror, mirrorViews: new Map(), titles: new Map(), inputs: this.inputsStamp(repo), pages, snap: null };
    this.dirty = false;
    this.loads++;
    this.onLoad?.();
    // Config may have moved the knowledge root: follow it.
    if (this.watching && this.watchedDir !== join(this.root, repo.config.knowledge_root)) this.follow(repo);
  }

  /** Config and CODEOWNERS live outside the watched knowledge root; stat them per call. */
  private inputsStamp(repo: Repo): string {
    const stamp = (abs: string) => {
      try {
        return statSync(abs).mtimeMs;
      } catch {
        return 0;
      }
    };
    // A mirror run rewrites its ownership records, so their directory's mtime changes.
    const mirror = repo.config.mirror.serve ? [stamp(join(stateDir(this.root), "mirror"))] : [];
    return [...[CONFIG_PATH, ...CODEOWNERS_LOCATIONS].map((rel) => stamp(join(this.root, rel))), ...mirror].join("|");
  }

  /** Load again on the next call. */
  invalidate(): void {
    this.dirty = true;
  }

  /** Mark the load stale on any change under the knowledge root. */
  watch(): void {
    if (this.watching) return;
    const repo = this.current().repo;
    this.watching = true;
    this.follow(repo);
  }

  /** Watch `repo`'s knowledge root, in place of whatever was watched before. */
  private follow(repo: Repo): void {
    this.stop();
    const dir = join(this.root, repo.config.knowledge_root);
    this.watchedDir = dir;
    try {
      statSync(dir);
    } catch {
      return; // not there yet: current() tries again on every call
    }
    const w = new Worker(WATCHER, { eval: true, workerData: dir });
    w.on("message", () => {
      // A worker stopped since may still have a report on its way, about another stream.
      if (this.watcher !== w) return;
      this.dirty = true;
      this.reported = true;
    });
    // A watch that failed (the root gone again, say) is tried again later (current).
    const lost = () => {
      if (this.watcher !== w) return;
      this.stop();
      this.retryAt = Date.now() + WATCH_SWEEP_MS;
    };
    w.on("error", lost);
    w.on("exit", lost);
    this.watcher = w;
  }

  close(): void {
    this.watching = false;
    this.stop();
  }

  private stop(): void {
    // Not waited for: the worker's own close can take seconds (WATCHER).
    void this.watcher?.terminate();
    this.watcher = null;
    this.reported = false;
  }
}

export class KnowledgeService {
  private readonly loader: RepoLoader;
  /** A loader this service made is its own to close; a shared one belongs to its owner. */
  private readonly ownsLoader: boolean;
  private loaded!: Loaded;
  private repo!: Repo;
  private index!: SearchIndex;
  private defaultBranch: string | null = null;

  /** Mirrored pages, when mirror.serve is on; one search index per audience (views). */
  private mirror: MirrorPage[] = [];
  private mirrorViews!: Map<string, MirrorView>;

  /** Team ACLs whose content this session has seen (write-path taint check). */
  private readonly tainted = new Set<string>();

  /** The random end of a drafted page's id and file name (replaced in tests). */
  private draftSuffix = () => randomBytes(6).toString("hex");

  /** `loader`: a load shared with other services (`docsworth serve`'s sessions); else its own. */
  constructor(
    private readonly root: string,
    private readonly identity: IdentitySource,
    private readonly now: () => Date = () => new Date(),
    loader?: RepoLoader,
  ) {
    this.ownsLoader = !loader;
    this.loader = loader ?? new RepoLoader(root);
    this.adopt(this.loader.current());
  }

  /** Load the repo again now. */
  reload(): void {
    this.loader.invalidate();
    this.current();
  }

  /**
   * Point at the loader's newest load, letting go of an older one. Only while no call of
   * this service is running: `docsworth serve` calls it for a session with no request in
   * flight, so an idle tab doesn't keep a whole old copy of the repo alive.
   */
  release(): void {
    const latest = this.loader.latest();
    if (latest && latest !== this.loaded) this.adopt(latest);
  }

  /** Take a new load, and drop what this service cached from the last one. */
  private adopt(loaded: Loaded): void {
    this.loaded = loaded;
    this.repo = loaded.repo;
    this.index = loaded.index;
    this.mirror = loaded.mirror;
    this.mirrorViews = loaded.mirrorViews;
    // Config may have changed: forget the cached branch.
    this.defaultBranch = null;
  }

  /** The watched directory and a pending reload live on the loader (tests read them here). */
  private get watchedDir(): string | null {
    return this.loader.watchedDir;
  }
  private get dirty(): boolean {
    return this.loader.pending;
  }
  private get live(): boolean {
    return this.loader.live;
  }

  /**
   * The mirrored pages `who` may see, each with links to the ones they can't see
   * redacted (and to repo pages they can't see: a wiki page can link to one by its URL),
   * and a search index over exactly that view: ranking, snippets and counts never draw on
   * a page outside it. One per audience (the caller's teams), rebuilt on reload.
   */
  private mirrorView(who: Identity) {
    const pages = visibleMirror(this.mirror, who);
    const key = audience(who);
    let view = this.mirrorViews.get(key);
    if (!view) {
      const seen = new Set(pages);
      const hidden = this.mirror.filter((m) => !seen.has(m));
      // Read from outside the knowledge root, so only a URL or a full path names a repo page.
      const redacted = pages.map((m) => ({ ...m, markdown: redactLinks(redactMirror(m, hidden, RESTRICTED), `${MIRROR_ORIGIN}/${m.id}.md`, this.repo, who) }));
      view = { pages: redacted, origin: pages, hidden, index: new SearchIndex(redacted.map((m) => ({ title: m.title, body: m.markdown, keywords: [m.id] }))) };
      this.mirrorViews.set(key, view);
    }
    return view;
  }

  /** Reload on the next call. */
  invalidate(): void {
    this.loader.invalidate();
  }

  /** Mark the index dirty on any change under the knowledge root. */
  watch(): void {
    this.loader.watch();
  }

  /** Stops this service's own watcher; a shared loader's is its owner's to stop. */
  close(): void {
    if (this.ownsLoader) this.loader.close();
  }

  private current(): Repo {
    const loaded = this.loader.current();
    if (loaded !== this.loaded) this.adopt(loaded);
    return this.repo;
  }

  /**
   * The knowledge actually being served: the checkout's HEAD and whether the served files
   * differ from it, plus a hash of the loaded config, ownership and pages. Refreshed after
   * every reload, so an audit event names the snapshot its answer came from.
   */
  snapshot(): Snapshot {
    const repo = this.current();
    const loaded = this.loaded;
    if (loaded.snap) return loaded.snap;
    const h = createHash("sha256");
    h.update(JSON.stringify(repo.config));
    h.update(JSON.stringify(repo.codeowners.rules.map((r) => [r.pattern, r.owners.map((o) => o.raw)])));
    for (const p of [...repo.pages].sort((a, b) => a.path.localeCompare(b.path))) h.update(`${p.path}\0${JSON.stringify(p)}\0`);
    for (const m of loaded.mirror) h.update(`${m.id}\0${JSON.stringify(m)}\0`);
    const head = spawnSync("git", ["-C", this.root, "rev-parse", "HEAD"], { encoding: "utf8" });
    const status = head.status === 0 ? spawnSync("git", ["-C", this.root, "--literal-pathspecs", "status", "--porcelain", "--", repo.config.knowledge_root, CONFIG_PATH, ...CODEOWNERS_LOCATIONS], { encoding: "utf8" }) : null;
    loaded.snap = {
      commit: head.status === 0 ? head.stdout.trim() : null,
      dirty: status && status.status === 0 ? status.stdout.trim().length > 0 : null,
      content_sha256: h.digest("hex"),
    };
    return loaded.snap;
  }

  /** Every page id, team and applies_to tag the repo uses: what an audited argument may record. */
  knownValues(): { ids: Set<string>; teams: Set<string>; tags: Set<string> } {
    const repo = this.current();
    return {
      ids: new Set([...repo.pages.map((p) => p.id), ...this.mirror.map((m) => m.id)]),
      teams: new Set([
        ...repo.pages.flatMap((p) => [p.owner_team, p.acl]),
        ...this.mirror.flatMap((m) => [m.acl, ...(m.owner_team ? [m.owner_team] : [])]),
        // Teams CODEOWNERS names in this org: a new page's owner may have no page yet.
        ...repo.codeowners.rules.flatMap((r) => r.owners.filter((o) => o.kind === "team" && o.org?.toLowerCase() === repo.config.github.org).map((o) => o.team!.toLowerCase())),
      ]),
      tags: new Set(repo.pages.flatMap((p) => p.applies_to ?? [])),
    };
  }

  /** Whether mirrored pages are served (mirror.serve). */
  mirrorServed(): boolean {
    return this.current().config.mirror.serve;
  }

  /** The org policy in force now (config is re-read when it changes). */
  policy(): Policy {
    return this.current().config.policy;
  }
  get org(): string {
    return this.repo.config.github.org;
  }

  /** Policy gate, checked on every call, before any page is resolved. */
  private permit(tool: string, who: Identity): void {
    const why = toolRefusal(this.current().config.policy, this.repo.config.github.org, tool, who);
    if (why) throw new ToolError("forbidden", why);
  }

  /** A page as every listing shows it to `who`: its title as they may see it (`titleOf`). */
  private summary(page: Page, who: Identity): PageSummary {
    const s = pageStatus(page, this.repo, this.now());
    return {
      id: page.id,
      title: this.titleOf(page, who),
      path: page.path,
      type: page.type,
      status: page.status,
      owner_team: page.owner_team,
      last_verified: page.last_verified,
      due: s.sla.due,
      sla_state: s.sla.state,
      citable: s.citable,
    };
  }

  /**
   * A page's title as `who` may see it. It's free text in a page they can see, so a page it
   * names that they can't see reads `[restricted page]`, as the same text in the body does.
   */
  private titleOf(page: Page, who: Identity): string {
    // Kept per load and audience: a 3,000-page list redacted every title on every call (about
    // 25 ms). Weakly, so a PR head's page (`check_pr`) isn't kept.
    const key = audience(who);
    let shown = this.loaded.titles.get(key);
    if (!shown) this.loaded.titles.set(key, (shown = new WeakMap()));
    let title = shown.get(page);
    if (title === undefined) shown.set(page, (title = this.pageText(page, who, page.title)));
    return title;
  }

  private resolve(id: unknown, who: Identity): Page {
    const page = typeof id === "string" ? this.current().byId.get(id) : undefined;
    if (!page || !canSee(page, who)) throw new ToolError("not_found", `no page with id \`${String(id)}\``);
    return page;
  }

  /** Any restricted page represented in a response (content, snippet or just its title)
   *  taints the session for the write-path check. */
  private taint(pages: Iterable<Pick<Page, "acl">>): void {
    for (const p of pages) if (p.acl !== ACL_INTERNAL) this.tainted.add(p.acl);
  }

  private noteRead(tool: string, pages: Page[]): void {
    this.taint(pages);
    if (!this.repo.config.usage_log || pages.length === 0) return;
    const file = join(this.root, ".knowledge/usage.jsonl");
    try {
      mkdirSync(dirname(file), { recursive: true });
      // Page ids and the tool only: queries can carry sensitive text and are never logged.
      appendFileSync(file, `${JSON.stringify({ ts: this.now().toISOString(), tool, ids: pages.map((p) => p.id) })}\n`);
    } catch {
      /* usage logging is best-effort and must never fail a read */
    }
  }

  async search(args: {
    query: string;
    type?: PageType;
    owner_team?: string;
    applies_to?: string;
    include_stale?: boolean;
    limit?: number;
    /** "text": snippets cut from the page as a reader sees it (the web app); else markdown. */
    snippets?: "markdown" | "text";
  }): Promise<{ results: SearchResult[]; excluded: Excluded[]; mirrored?: MirroredHit[]; note?: string; snippets?: "text" }> {
    if (!args.query?.trim()) throw new ToolError("invalid", "query is empty");
    const asText = args.snippets === "text";
    // Cut from the redacted page either way: text only takes markup away. Each is at most 240
    // characters around the query; a text window isn't the markdown one's, which may end
    // inside markup (docs/security-model.md, "Redacted links").
    const cut = (markdown: string) => snippet(asText ? plainText(markdown) : markdown, args.query);
    const who = await this.identity.get();
    this.permit("search", who);
    const repo = this.current();
    const includeStale = Boolean(args.include_stale) && repo.config.policy.include_stale !== "denied";
    const limit = Math.min(Math.max(args.limit ?? 8, 1), 25);
    const now = this.now();

    const visible = new Set(visiblePages(repo, who));
    const accept = (i: number) => {
      const p = repo.pages[i]!;
      return (
        visible.has(p) &&
        (!args.type || p.type === args.type) &&
        (!args.owner_team || p.owner_team === args.owner_team) &&
        (!args.applies_to || (p.applies_to ?? []).includes(args.applies_to))
      );
    };

    const results: SearchResult[] = [];
    const excluded: Excluded[] = [];
    for (const hit of this.index.search(args.query, limit * 3, accept)) {
      const page = repo.pages[hit.index]!;
      const status = pageStatus(page, repo, now);
      if (!status.citable && !includeStale) {
        if (excluded.length < 5) excluded.push({ id: page.id, title: this.titleOf(page, who), owner_team: page.owner_team, reason: status.gate_reason! });
        continue;
      }
      if (results.length >= limit) continue;
      results.push({
        ...this.summary(page, who),
        snippet: cut(this.pageText(page, who)),
        score: hit.score,
        ...(status.citable ? {} : { gate: status.gate_reason }),
      });
    }
    // Mirrored pages, from this caller's view only, in a list of their own: never in
    // `results`, never citable. Filters on page type and owner don't apply to them.
    const mirrored: MirroredHit[] = [];
    if (this.mirror.length && !args.type && !args.applies_to) {
      const view = this.mirrorView(who);
      for (const hit of view.index.search(args.query, MIRROR_LIMIT * 3, (i) => !args.owner_team || view.pages[i]!.owner_team === args.owner_team)) {
        if (mirrored.length >= MIRROR_LIMIT) break;
        // Served from memory, so checked against its file first: one edited or deleted
        // since loading is dropped, and the mirror reloaded on the next call.
        if (!stillOwned(view.origin[hit.index]!)) {
          this.invalidate();
          continue;
        }
        const m = view.pages[hit.index]!;
        mirrored.push({ id: m.id, title: m.title, source: m.source, source_url: m.url, owner_team: m.owner_team, last_edited: m.last_edited, citable: false, snippet: cut(m.markdown) });
      }
      this.taint(mirrored.map((h) => view.pages.find((m) => m.id === h.id)!));
    }
    this.noteRead("search", results.map((r) => repo.byId.get(r.id)!));
    this.taint(excluded.map((e) => repo.byId.get(e.id)!));
    const notes = [...(excluded.length ? [NOT_CITABLE_NOTE] : []), ...(mirrored.length ? [MIRRORED_NOTE] : [])];
    return { results, excluded, ...(mirrored.length ? { mirrored } : {}), ...(notes.length ? { note: notes.join(" ") } : {}), ...(asText ? { snippets: "text" as const } : {}) };
  }

  /** A page that isn't citable comes back without its text unless `include_stale` (and the policy allows it). */
  async read(args: { id: string; include_stale?: boolean }) {
    return (await this.readWith("read", args, true, false)).shown;
  }

  /**
   * `read` for `tool`, with what it read: the page, the caller and the repo, from the one look
   * at the repo after the only await. A caller that builds more of its answer from these
   * (ui_page's links) answers from that same look, as `read` does: a reload after it can't mix
   * in. Only an agent's `read` goes in the usage log. `alwaysText`: the page's text even when
   * it isn't citable (ui_page, the web app's view).
   */
  private async readWith(tool: string, args: { id: string; include_stale?: boolean }, usage: boolean, alwaysText: boolean) {
    const who = await this.identity.get();
    this.permit(tool, who);
    if (typeof args.id === "string" && args.id.startsWith("mirror:")) return { kind: "mirror" as const, shown: this.readMirror(args.id, who) };
    const page = this.resolve(args.id, who);
    const repo = this.repo;
    const s = pageStatus(page, this.repo, this.now());
    const flags = [
      ...(s.sla.state === "overdue" ? ["past_sla"] : []),
      ...(s.sla.state === "due_soon" ? ["due_soon"] : []),
      ...(page.status !== "canonical" ? [page.status] : []),
      ...(!s.owned ? ["unowned"] : []),
    ];
    if (usage) this.noteRead("read", [page]);
    else this.taint([page]);
    // Decided here, after the only await, from the look at the repo `permit` just took: a
    // policy that changed while the identity was resolving is already in force.
    const denied = repo.config.policy.include_stale === "denied";
    const withText = s.citable || alwaysText || (Boolean(args.include_stale) && !denied);
    const shown: ReadPage = {
      ...this.summary(page, who),
      review_every: page.review_every,
      acl: page.acl,
      // Only ids the caller could look up: a hidden page's id would name it, and so would
      // the id of a page that didn't load (its ACL can't be read). A mirrored page's id
      // can't be here: `supersedes` holds canonical ids, which can't hold the `:` every
      // mirror id has (schema.ts `ID`), so a page that names one doesn't load at all.
      supersedes: (page.supersedes ?? []).filter((id) => this.showsId(id, who)),
      applies_to: page.applies_to ?? [],
      flags,
      ...(s.citable ? {} : { gate_reason: s.gate_reason }),
      // A page that isn't citable: its owner and why, never its text, as search's `excluded`.
      ...(withText ? { content: this.pageText(page, who) } : { note: args.include_stale && denied ? WITHHELD_BY_POLICY_NOTE : WITHHELD_NOTE }),
    };
    // The description as `who` may see it, for ui_page: free text, so a link in it to a page
    // they can't see is redacted as the body's is. From this same look at the repo.
    const description = typeof page.description === "string" ? this.pageText(page, who, page.description) : null;
    return { kind: "page" as const, shown, page, who, repo, description };
  }

  /**
   * May `who` be told page id `id` (in `supersedes`, say)? Only a page they can see, or an id
   * that is no page at all: a hidden page's id would name it, and so would the id of a page that
   * didn't load (its ACL can't be read).
   */
  private showsId(id: unknown, who: Identity): boolean {
    if (typeof id !== "string") return false;
    const p = this.repo.byId.get(id);
    return p ? canSee(p, who) : !this.repo.invalid.some((i) => i.id === id);
  }

  /**
   * Does frontmatter `data` name a page `who` can't see, where their view of it shows nothing:
   * a `supersedes` id `read` leaves out, or a value (the description, or a field `read` never
   * shows) that redaction changes for them? Every string is read as parsed, so a YAML escape
   * can't hide a path; each value once, as an anchor's alias can hold the anchor itself.
   */
  private frontmatterHides(page: Page, who: Identity, data: Record<string, unknown>): boolean {
    const supersedes = data.supersedes ?? [];
    if ((Array.isArray(supersedes) ? supersedes : [supersedes]).some((id) => !this.showsId(id, who))) return true;
    const seen = new Set<object>();
    const strings = (v: unknown): string[] =>
      typeof v === "string" ? [v] : v && typeof v === "object" && !seen.has(v) ? (seen.add(v), Object.values(v).flatMap(strings)) : [];
    return strings(data).some((v) => this.pageText(page, who, v) !== v);
  }

  /**
   * A repo page's text as `who` may see it: links to pages, or mirrored pages, they can't see
   * redacted. The mirrored pages hidden from them are worked out here, not taken from their
   * mirror view: an audience that is only asked about (ui_page's taint) needs no index built.
   */
  private pageText(page: Page, who: Identity, body = page.body): string {
    const text = redactLinks(body, page.path, this.repo, who);
    return this.mirror.length ? redactHiddenLinks(text, this.mirror.filter((m) => !canSee(m, who)), RESTRICTED) : text;
  }

  /** A mirrored page, as context: never citable. Hidden and unknown ids read the same. */
  private readMirror(id: string, who: Identity) {
    this.current();
    const view = this.mirror.length ? this.mirrorView(who) : undefined;
    const at = view ? view.pages.findIndex((p) => p.id === id) : -1;
    const m = at >= 0 ? view!.pages[at] : undefined;
    // Changed since loading: don't serve it, and reload on the next call.
    const changed = Boolean(m) && !stillOwned(view!.origin[at]!);
    if (changed) this.invalidate();
    if (!m || changed) throw new ToolError("not_found", `no page with id \`${id}\``);
    this.taint([m]);
    return {
      id: m.id,
      title: m.title,
      source: m.source,
      space: m.space,
      source_url: m.url,
      owner_team: m.owner_team,
      last_edited: m.last_edited,
      acl: m.acl,
      citable: false,
      flags: ["mirrored"],
      gate_reason: `mirrored from ${m.source === "confluence" ? "Confluence" : "Notion"}: a copy of the old wiki, not a verified page`,
      content: m.markdown,
    };
  }

  async list(args: { path?: string; type?: PageType } = {}) {
    const who = await this.identity.get();
    this.permit("list", who);
    const repo = this.current();
    const visible = visiblePages(repo, who);
    if (args.type) {
      if (!PAGE_TYPES.includes(args.type)) throw new ToolError("invalid", `unknown type \`${args.type}\``);
      const pages = visible.filter((p) => p.type === args.type);
      this.taint(pages);
      return { type: args.type, pages: pages.map((p) => this.summary(p, who)) };
    }

    const root = repo.config.knowledge_root;
    const rel = posix.normalize((args.path ?? "").replace(/^\/+|\/+$/g, "") || ".");
    if (rel.startsWith("..")) throw new ToolError("invalid", "path must stay inside the knowledge root");
    const dir = rel === "." ? root : `${root}/${rel}`;

    const inDir = visible.filter((p) => posix.dirname(p.path) === dir);
    // Only directories that contain at least one visible page, so a team-only
    // directory's existence is not revealed.
    const dirs = [
      ...new Set(
        visible
          .filter((p) => p.path.startsWith(`${dir}/`) && posix.dirname(p.path) !== dir)
          .map((p) => p.path.slice(dir.length + 1).split("/")[0]!),
      ),
    ].sort();
    const index = inDir.find((p) => posix.basename(p.path) === "index.md");
    if (!index && inDir.length === 0 && dirs.length === 0) throw new ToolError("not_found", `no directory \`${rel}\``);
    this.taint(inDir);
    return {
      path: rel,
      index: index ? this.summary(index, who) : null,
      pages: inDir.filter((p) => p !== index).map((p) => this.summary(p, who)),
      dirs: dirs.map((d) => (rel === "." ? d : `${rel}/${d}`)),
    };
  }

  async stale(args: { owner_team?: string } = {}): Promise<{ pages: StaleEntry[] }> {
    const who = await this.identity.get();
    this.permit("stale", who);
    const repo = this.current();
    const pages = this.titled(listStale(visiblePages(repo, who), repo, this.now(), args.owner_team), who);
    this.taint(pages.map((p) => repo.byId.get(p.id)!));
    return { pages };
  }

  /**
   * Stale entries with each title as `who` may see it (`titleOf`). The page is found by its
   * path, not its id: two pages can share an id (lint refuses it, the loader keeps both), and
   * `byId` has only the first, which may be one `who` can't see.
   */
  private titled(entries: StaleEntry[], who: Identity): StaleEntry[] {
    return entries.map((e) => ({ ...e, title: this.titleOf(this.repo.byPath.get(e.path)!, who) }));
  }

  // The web app's views (HTTP sessions only; tool-registry.ts). Each answers to the `list`
  // policy, works over visiblePages like every read, and taints the session with exactly
  // the restricted pages its response names, as `list` does.

  /**
   * Who is served, whether writes would work, and what pro adds, for the app's header and
   * settings: `pro`, the panels pro supplies (none yet), and `pro_commands`, its commands
   * when pro loads beside the server.
   */
  async uiCapabilities(opts: { pro?: string[]; proCommands?: readonly string[] } = {}) {
    const who = await this.identity.get();
    this.permit("ui_capabilities", who);
    const repo = this.current();
    const config = repo.config;
    // Owners the app can offer: teams of pages the caller sees, and the teams CODEOWNERS
    // names (it is part of the repository). Names only, never a page: nothing is tainted.
    const teams = [
      ...new Set([
        ...visiblePages(repo, who).map((p) => p.owner_team),
        ...repo.codeowners.rules.flatMap((r) => r.owners.filter((o) => o.kind === "team" && o.org?.toLowerCase() === config.github.org).map((o) => o.team!.toLowerCase())),
      ]),
    ].sort();
    // The write tools the policy lets this identity call (each also needs what follows).
    const allowed = [...WRITE_TOOLS].filter((t) => !toolRefusal(config.policy, config.github.org, t, who)).sort();
    const writesOff =
      config.policy.writes === "disabled"
        ? "writes are disabled by policy (policy.writes in .knowledge/config.yaml)"
        : who.mode !== "github" || !config.github.repo
          ? "writes need github.repo in .knowledge/config.yaml and a GitHub token"
          : !who.canWrite
            ? `your token has no push access to ${config.github.repo}`
            : allowed.length === 0
              ? "the policy allows you none of the write tools"
              : null;
    return {
      mode: who.mode,
      login: who.login,
      org: config.github.org,
      repo: config.github.repo ?? null,
      writes: writesOff === null,
      write_tools: writesOff === null ? allowed : [],
      teams,
      ...(writesOff ? { writes_off: writesOff } : {}),
      pro: opts.pro ?? [],
      pro_commands: [...(opts.proCommands ?? [])],
    };
  }

  /**
   * Counts over the caller's visible pages, by team, with what is due soon and what is stale.
   * `list_limit` keeps a big repo's overview short: the first of each list, the most pressing
   * first, with `due_soon_total` and `stale_total`. Only the pages returned are named, so only
   * those taint the session; the counts above the lists name no page.
   */
  async uiOverview(args: { list_limit?: number } = {}) {
    const who = await this.identity.get();
    this.permit("ui_overview", who);
    const repo = this.current();
    const visible = visiblePages(repo, who);
    const pages = visible.map((p) => ({ page: p, s: this.summary(p, who) }));
    // A deprecated page is retired, not up for review: like coverage and stale, the review
    // counts leave it out, so they agree with the stale list below.
    const sla = (xs: typeof pages, state: "overdue" | "due_soon") => xs.filter((x) => x.s.status !== "deprecated" && x.s.sla_state === state);
    const tally = (xs: typeof pages) => ({
      pages: xs.length,
      citable: xs.filter((x) => x.s.citable).length,
      overdue: sla(xs, "overdue").length,
      due_soon: sla(xs, "due_soon").length,
    });
    const dueSoon = sla(pages, "due_soon").sort((a, b) => (a.s.due ?? "").localeCompare(b.s.due ?? ""));
    const stale = listStale(visible, repo, this.now());
    const first = <T>(xs: T[]) => (args.list_limit === undefined ? xs : xs.slice(0, args.list_limit));
    const dueShown = first(dueSoon);
    const staleShown = first(stale);
    this.taint([...dueShown.map((x) => x.page), ...staleShown.map((e) => repo.byId.get(e.id)!)]);
    return {
      as_of: formatDate(utcToday(this.now())),
      totals: { ...tally(pages), draft: pages.filter((x) => x.s.status === "draft").length, deprecated: pages.filter((x) => x.s.status === "deprecated").length },
      teams: [...new Set(pages.map((x) => x.s.owner_team))].sort().map((team) => ({ team, ...tally(pages.filter((x) => x.s.owner_team === team)) })),
      due_soon: dueShown.map((x) => x.s),
      stale: this.titled(staleShown, who),
      due_soon_total: dueSoon.length,
      stale_total: stale.length,
      // Files under the knowledge root that aren't valid pages, which nothing here serves: a
      // count only, of every audience, never a path or a name (the owner's call, 2026-11-12;
      // anyone this server answers can read the repository's files anyway). It's what
      // loadRepo walked, so exactly what `docsworth lint` lists as frontmatter errors; like
      // every page and lint since the first loader, it skips dot-directories (walkMarkdown).
      skipped_files: repo.invalid.length,
    };
  }

  /**
   * A page as `read` shows it, with `links`: the repo path and id of each visible page it
   * links to, so the app can route those links. Taints the session with the page and those.
   */
  async uiPage(args: { id: string }) {
    // The web app shows every visible page's text, labelled: a person reads it to fix it.
    const r = await this.readWith("ui_page", { id: args.id }, false, true);
    if (r.kind === "mirror") return { ...r.shown, links: {} }; // a mirrored page links to no repo page
    // The links come from the look at the repo the read took, with its caller: the links in
    // what the caller is shown, never a later look that a reload could have changed.
    const { page, who, repo } = r;
    const shown = {
      ...r.shown,
      content: r.shown.content ?? "", // always there: read with alwaysText
      description: r.description,
      // Said, not inferred from the placeholder: a hidden reference definition leaves none.
      ...(r.shown.title !== page.title ? { title_redacted: true } : {}),
      ...(r.description !== (page.description ?? null) ? { description_redacted: true } : {}),
    };
    // The links in what the caller is shown: redaction can drop a whole line, and a link to
    // a visible page on it with it, which then names nothing and taints nothing.
    const linked = new Map<string, Page>();
    // The loader's links, and CommonMark's (link text with brackets in it, say): every page
    // either names is linked, and taints, as before.
    const fromCommonMark = pageLinks(shown.content).filter((d) => d && !EXTERNAL.test(d)).map(linkPath);
    for (const link of new Set([...extractLinks(shown.content), ...fromCommonMark])) {
      const target = repo.byPath.get(resolveLink(page.path, link));
      if (target && target !== page && canSee(target, who)) linked.set(target.path, target);
    }
    this.taint(linked.values());
    // The body and the description can name a team's page in forms those collectors don't read
    // (an HTML anchor, an absolute URL), and the title and the description get no routes at
    // all: the app shows them as text. Redaction reads every form, so ask it.
    this.taint(this.teamsNamed(page, who, page.body, shown.content));
    this.taint(this.teamsNamed(page, who, page.title, shown.title));
    if (typeof page.description === "string") this.taint(this.teamsNamed(page, who, page.description, shown.description!));
    return { ...shown, links: Object.fromEntries([...linked].map(([path, p]) => [path, p.id])) };
  }

  /**
   * The caller's teams whose pages `text` of `page` names where `who` is shown it (`shown`), as
   * ACLs to taint with. Being on a team is the only way to see its pages, so the text as a
   * reader without that team sees it differs from what `who` sees only where it names one of
   * them, in whatever form redaction reads. One redaction per team the caller is on.
   */
  private teamsNamed(page: Page, who: Identity, text: string, shown: string): { acl: string }[] {
    return [...who.teams]
      .filter((team) => this.pageText(page, { ...who, teams: new Set([...who.teams].filter((t) => t !== team)) }, text) !== shown)
      .map((acl) => ({ acl }));
  }

  /**
   * Visible pages and the links between them. A link to a page the caller can't see is no
   * edge; `has_restricted_links` says a page has one, exactly as its `read` text shows a
   * placeholder for it, so the graph reveals nothing `read` doesn't.
   *
   * `max_nodes` keeps a big repo drawable: past it, the most-linked pages (links between
   * visible pages only; ties by id) and the links among them. `total` says how many it
   * chose from, and `teams` how many visible pages each team has, a count that names no
   * page. Only the returned pages are named, so only those taint the session.
   */
  async uiGraph(args: { owner_team?: string; max_nodes?: number } = {}) {
    const who = await this.identity.get();
    this.permit("ui_graph", who);
    const repo = this.current();
    const all = visiblePages(repo, who);
    // One team's pages, for its page in the app: only those are named, so only those taint.
    const visible = all.filter((p) => !args.owner_team || p.owner_team === args.owner_team);
    const linked = (among: Set<Page>) => {
      const edges = new Map<string, { from: Page; to: Page }>();
      for (const p of among)
        for (const link of p.links) {
          const target = repo.byPath.get(resolveLink(p.path, link));
          if (target && target !== p && among.has(target)) edges.set(`${p.id}\0${target.id}`, { from: p, to: target });
        }
      return [...edges.values()];
    };
    let shown = visible;
    let edges = linked(new Set(visible));
    if (args.max_nodes !== undefined && visible.length > args.max_nodes) {
      const degree = new Map<Page, number>();
      for (const e of edges) for (const p of [e.from, e.to]) degree.set(p, (degree.get(p) ?? 0) + 1);
      shown = [...visible].sort((a, b) => (degree.get(b) ?? 0) - (degree.get(a) ?? 0) || a.id.localeCompare(b.id)).slice(0, args.max_nodes);
      const kept = new Set(shown);
      edges = edges.filter((e) => kept.has(e.from) && kept.has(e.to));
    }
    const teams = new Map<string, number>();
    for (const p of all) teams.set(p.owner_team, (teams.get(p.owner_team) ?? 0) + 1);
    this.taint(shown);
    return {
      nodes: shown.map((p) => ({ ...this.summary(p, who), has_restricted_links: this.pageText(p, who).includes(RESTRICTED) })),
      edges: edges.map((e) => ({ from: e.from.id, to: e.to.id })),
      total: visible.length,
      teams: [...teams].sort(([a], [b]) => a.localeCompare(b)).map(([team, pages]) => ({ team, pages })),
    };
  }

  /** What every write needs first: the policy, a live identity, a GitHub repo. */
  private async writeIdentity(tool: string) {
    // A global switch needs no identity: refuse before GitHub is asked anything.
    if (this.current().config.policy.writes === "disabled") this.permit(tool, LOCAL_IDENTITY_FOR_POLICY);
    const who = await this.identity.fresh();
    this.permit(tool, who);
    const gh = this.identity.github;
    const repoSlug = this.current().config.github.repo;
    if (who.mode !== "github" || !gh || !repoSlug)
      throw new ToolError("unavailable", "writes need github.repo in .knowledge/config.yaml and a GitHub token");
    return { who, gh, repoSlug };
  }

  private async pushContext(who: Identity, gh: GitHubClient, repoSlug: string) {
    if (!who.canWrite) throw new ToolError("forbidden", `your token has no push access to ${repoSlug}`);
    return this.baseBranch(gh, repoSlug);
  }

  /** The default branch, resolved once. Needs no push access: check_pr reads it too. */
  private async baseBranch(gh: GitHubClient, repoSlug: string): Promise<string> {
    this.defaultBranch ??= this.repo.config.github.default_branch ?? (await gh.getRepo(repoSlug)).default_branch;
    return this.defaultBranch;
  }

  /** Common preamble for writes to a page: live identity, visibility, a GitHub repo. */
  private async writeContext(tool: string, id: string) {
    const { who, gh, repoSlug } = await this.writeIdentity(tool);
    const page = this.resolve(id, who);
    const base = await this.pushContext(who, gh, repoSlug);
    return { who, gh, repoSlug, page, base };
  }

  /** The same for a write that creates a page: no id to resolve. */
  private async newWriteContext(tool: string) {
    const { who, gh, repoSlug } = await this.writeIdentity(tool);
    const base = await this.pushContext(who, gh, repoSlug);
    return { who, gh, repoSlug, base };
  }

  /** The taint check: a session that saw team-only pages writes only into pages with that audience. */
  private refuseLeak(tool: string, acl: string, what: string): void {
    const leaking = [...this.tainted].filter((a) => a !== acl);
    if (leaking.length)
      throw new ToolError(
        "forbidden",
        `this session read pages restricted to ${leaking.map((a) => `@${this.repo.config.github.org}/${a}`).join(", ")}; ${tool} can only ${what} (this ${tool === "draft_page" ? "one would be" : "page is"} \`${acl}\`)`,
      );
  }

  async proposeEdit(args: {
    id: string;
    edits?: Edit[];
    body?: string;
    content?: string;
    append?: string;
    /** Fields set on the frontmatter as it is on the default branch, alone or with a change to the text. */
    frontmatter?: FieldChanges;
    reason: string;
    draft?: boolean;
    polish?: boolean;
  }) {
    if (!args.reason?.trim()) throw new ToolError("invalid", "a reason is required");
    const modes = (args.edits ? 1 : 0) + (args.body !== undefined ? 1 : 0) + (args.content !== undefined ? 1 : 0) + (args.append !== undefined ? 1 : 0);
    if (modes > 1) throw new ToolError("invalid", "give exactly one of `edits`, `body`, `content` or `append`");
    if (modes === 0 && args.frontmatter === undefined) throw new ToolError("invalid", "give exactly one of `edits`, `body`, `content` or `append`, or `frontmatter`");
    // Checked before GitHub is asked anything, so a refusal leaves no branch.
    let fields: FieldChanges | undefined;
    if (args.frontmatter !== undefined) {
      if (args.content !== undefined) throw new ToolError("invalid", "`frontmatter` can't go with `content`, which is the whole file: set the fields in it");
      if (args.polish) throw new ToolError("invalid", "a polish keeps the frontmatter as it is, so it can't set `frontmatter`");
      try {
        fields = checkFields(args.frontmatter);
      } catch (err) {
        throw new ToolError("invalid", (err as Error).message);
      }
      // In `read`, the placeholder stands where a link the caller can't see is: in the
      // frontmatter it would read as one, and a hidden-link page's count check would trip on it.
      for (const k of ["title", "description"] as const)
        if (fields[k]?.includes(RESTRICTED)) throw new ToolError("invalid", `\`${k}\` can't hold \`${RESTRICTED}\`, which \`read\` shows in place of a link you can't see`);
    }
    if (args.append !== undefined) {
      if (!args.append.trim()) throw new ToolError("invalid", "`append` is empty");
      if (args.polish) throw new ToolError("invalid", "an `append` adds text, so it can't be a polish");
      // In `read`, the placeholder stands where a link the caller can't see is; written
      // into the page it would read as one.
      if (args.append.includes(RESTRICTED)) throw new ToolError("invalid", `\`append\` contains \`${RESTRICTED}\`, which \`read\` shows in place of a link you can't see; leave it out`);
    }
    const { who, gh, repoSlug, page, base } = await this.writeContext("propose_edit", args.id);

    // Taint check: once this session has seen a team-only page, refuse to write into a
    // page with a different (broader) audience, which could carry that content out.
    this.refuseLeak("propose_edit", page.acl, "target pages with the same audience");

    let checked: string | undefined;
    // The `frontmatter` fields the PR changes from the default branch's, by whichever argument:
    // one already holding its value isn't one.
    let changedFields: string[] = [];
    const retiring = () => changedFields.includes("status") && fields?.status === "deprecated";
    const pr = await openPr(gh, {
      repo: repoSlug,
      baseBranch: base,
      verb: "propose",
      pageId: page.id,
      path: page.path,
      transform: (current) => {
        // A link the caller can't see shows in `read` as a placeholder. Checked before
        // anything is applied, so neither a refusal nor whether an edit matched can tell
        // the caller anything about it. On such a page no whole new body or file is taken,
        // and no polish: written from the redacted view, they would overwrite or drop those
        // links, and a polish refusal would name them. `edits`, an append and `frontmatter` are.
        // An append alone adds to the page as it is on the default branch, and writes nothing
        // else: as before `frontmatter`, nothing of the rest is checked, the frontmatter included.
        if (args.append !== undefined && !fields) return `${current.replace(/\s*$/, "")}\n\n${args.append.trim()}\n`;
        const { data, body: currentBody } = splitFrontmatter(current);
        // As `read` shows it: links to hidden repo pages and, when the mirror is served,
        // to hidden mirrored pages.
        const hidesLinks = this.pageText(page, who, currentBody) !== currentBody;
        // A whole new body or file, written from a view with links redacted, would overwrite or
        // drop them. An append and `frontmatter` write none of the caller's view of the body.
        if (hidesLinks && (args.polish || args.body !== undefined || args.content !== undefined))
          throw new ToolError(
            "invalid",
            `this page links to pages you can't see (\`${RESTRICTED}\` in \`read\`), so ${args.polish ? "it can't be polished from your view" : "a whole new `body` or `content` written from your view would overwrite or drop those links"}; propose specific changes with \`edits\` instead`,
          );
        // The frontmatter, as the default branch has it, can name a page the caller can't see
        // where their view shows nothing of it (a `supersedes` id `read` leaves out). A whole new
        // file written from that view would drop it. `body` keeps the frontmatter as it is.
        if (args.content !== undefined && !data)
          throw new ToolError("invalid", "this page's frontmatter on the default branch can't be read, so a whole new `content` can't be checked against it; propose the change with `edits` instead");
        if (args.content !== undefined && this.frontmatterHides(page, who, data!))
          throw new ToolError(
            "invalid",
            "this page's frontmatter names pages you can't see, so a whole new `content` written from your view would drop them; propose the text with `body` or `edits`, and fields with `frontmatter`, instead",
          );
        // The same for the description, as the default branch has it: one the caller sees
        // redacted can't be replaced from that view. Only a string is compared: pageText reads
        // the page's body when given none.
        const description = data?.description;
        if (fields && "description" in fields && typeof description === "string" && this.pageText(page, who, description) !== description)
          throw new ToolError("invalid", "this page's description links to a page you can't see, so it can't be replaced from your view");
        // And the title: shown redacted (`titleOf`), it can't be replaced from that view either.
        const title = data?.title;
        if (fields && "title" in fields && typeof title === "string" && this.pageText(page, who, title) !== title)
          throw new ToolError("invalid", "this page's title links to a page you can't see, so it can't be replaced from your view");
        let next = current;
        try {
          if (args.edits) next = applyEdits(current, args.edits);
          else if (args.body !== undefined) next = replaceBody(current, args.body);
          else if (args.content !== undefined) next = args.content;
          // An append adds to the page as it is on the default branch: the caller's view of
          // the rest, redacted or stale, never goes back into it.
          else if (args.append !== undefined) next = `${current.replace(/\s*$/, "")}\n\n${args.append.trim()}\n`;
          if (fields) {
            const unset = next;
            // The caller's `edits` may have changed the frontmatter: a refusal then names them.
            const head = (t: string) => t.slice(0, frontmatterSpan(t)?.bodyStart ?? 0);
            next = setFields(next, fields, undefined, head(unset) === head(current) ? "main" : "edits");
            const [was, now] = [data ?? {}, splitFrontmatter(next).data ?? {}];
            changedFields = Object.keys(fields).filter((k) => !isDeepStrictEqual(was[k], now[k])).sort();
          }
          assertProtectedFieldsUnchanged(current, next);
        } catch (err) {
          throw new ToolError("invalid", (err as Error).message);
        }
        // An edit that writes the placeholder would leave it where a reader expects a link.
        // Each edit's own text is checked: a total could balance a literal one removed.
        if (hidesLinks && ((args.edits ?? []).some((e) => e.new.includes(RESTRICTED)) || count(next, RESTRICTED) > count(current, RESTRICTED)))
          throw new ToolError("invalid", `the proposal contains \`${RESTRICTED}\`, which \`read\` shows in place of a link you can't see; writing it would replace that link. Leave those parts out: use \`edits\` and change only the text around them`);
        // A polish keeps the frontmatter byte for byte and every link target, so the page
        // stays as valid as it was: lint's page checks read only those.
        if (args.polish) {
          const changes = polishChanges(current, next);
          if (changes.length)
            throw new ToolError("invalid", `a polish must not change what the page says, but this one ${changes.slice(0, 8).join("; ")}${changes.length > 8 ? `; and ${changes.length - 8} more` : ""}. Keep those as they are, or propose it as an ordinary edit`);
          checked = polishSummary(current);
        }
        return next;
      },
      // Worked out after the transform, which finds what the fields change.
      commitMessage: () => `docs(${page.id}): ${args.polish ? "polish" : retiring() ? "retire" : args.append !== undefined ? "proposed addition" : "proposed edit"}\n\n${args.reason.trim()}`,
      title: () => (args.polish ? `polish(${page.id}): ${page.title}` : retiring() ? `Retire: ${page.title}` : args.append !== undefined ? `Proposed addition: ${page.title}` : `Proposed edit: ${page.title}`),
      body: () => [
        `**Page:** \`${page.id}\` (${page.path}), owned by @${this.repo.config.github.org}/${page.owner_team}`,
        "",
        // Not "by the agent": a person may have written it in the web app, and the server
        // can't tell who did (any client can call serve's /mcp and name itself).
        "**Reason given:**",
        "",
        args.reason.trim(),
        // The names only: the diff shows the values, and page text here would render, mentions included.
        ...(changedFields.length ? ["", `**Fields changed:** ${changedFields.join(", ")}`] : []),
        ...(checked
          ? [
              "",
              "**Polish guard:** " + checked + ".",
              "The guard compares structure only. It can't tell when a reworded sentence now means something else, so please read the diff before approving.",
            ]
          : []),
        "",
        `_Opened by Docsworth \`propose_edit\` on behalf of @${who.login}. Nothing merges without owner review._`,
      ].join("\n"),
      draft: args.draft,
    });
    return { pr_url: pr.url, pr_number: pr.number, branch: pr.branch };
  }

  /**
   * A new page, as a draft PR. The server picks its id and file name, each ending in 12
   * random hex digits: a caller-chosen name could be aimed at a hidden page, and "already
   * exists" would then say it is there. The title still sets the slug, so CODEOWNERS
   * rules that match file names (`runbooks/payments-*`) still apply.
   */
  async draftPage(args: {
    type: NewPageType;
    title: string;
    owner_team: string;
    acl?: string;
    dir?: string;
    description?: string;
    body: string;
    source_url?: string;
    reason: string;
    draft?: boolean;
  }) {
    if (!args.reason?.trim()) throw new ToolError("invalid", "a reason is required");
    const oneLine = (v: string | undefined, name: string, max: number) => {
      if (v !== undefined && !isOneLine(v, max)) throw new ToolError("invalid", `\`${name}\` must be one line of 1 to ${max} characters`);
    };
    oneLine(args.title, "title", 200);
    oneLine(args.description, "description", 280);
    if (!(args.type in NEW_PAGE_PREFIX)) throw new ToolError("invalid", "`type` must be runbook, service, guide or policy; ADRs are written by hand");
    if (!args.body?.trim()) throw new ToolError("invalid", "`body` is empty");
    if (args.body.length > DRAFT_MAX_CHARS) throw new ToolError("invalid", `\`body\` is over ${DRAFT_MAX_CHARS / 1024} KB`);
    let source: string | undefined;
    if (args.source_url !== undefined) {
      const url = URL.canParse(args.source_url) ? new URL(args.source_url) : null;
      if (!url || !/^https?:$/.test(url.protocol) || url.href.length > 2000 || /[\s<>]/.test(url.href)) throw new ToolError("invalid", "`source_url` must be an http or https URL");
      source = url.href;
    }
    const { who, gh, repoSlug, base } = await this.newWriteContext("draft_page");
    const repo = this.current();
    const acl = args.acl ?? ACL_INTERNAL;
    if (acl !== ACL_INTERNAL && !who.teams.has(acl.toLowerCase()))
      throw new ToolError("forbidden", `a new page's \`acl\` must be \`internal\` or a team you're on, not \`${acl}\``);
    this.refuseLeak("draft_page", acl, "create pages with the same audience");

    const today = formatDate(utcToday(this.now()));
    const slug = slugify(args.title).slice(0, 40).replace(/-+$/, "") || "page";
    const body = `${source ? `> Captured from <${source}> on ${today}. Review it before merging.\n\n` : ""}${args.body.replace(/\s*$/, "")}\n`;
    // Where CODEOWNERS routes by file name (`runbooks/payments-*`), a name the directory's
    // own rule gives to another team is tried again as `<owner_team>-<slug>-<hex>`. Still
    // server-named, and the owner check in buildNewPage decides, as for the plain name.
    const teamPrefix = slugify(args.owner_team);
    for (let attempt = 0; attempt < DRAFT_NAME_ATTEMPTS; attempt++) {
      const suffix = this.draftSuffix();
      const build = (stem: string) =>
        buildNewPage(repo, {
          type: args.type,
          title: args.title,
          id: `${NEW_PAGE_PREFIX[args.type]}-${stem}`,
          slug: stem,
          ownerTeam: args.owner_team,
          status: "draft",
          dir: args.dir,
          acl,
          description: args.description,
          body,
          now: this.now(),
        });
      const plain = build(`${slug}-${suffix}`);
      const mismatch = !plain.ok && plain.problem.kind === "owner_mismatch" ? plain.problem : null;
      const built = mismatch ? build(`${teamPrefix}-${slug}-${suffix}`) : plain;
      if (!built.ok) {
        const p = built.problem;
        // A name already in use: pick another, and never say which.
        if (p.kind === "id_taken" || p.kind === "path_taken") continue;
        if (p.kind === "bad_dir") throw new ToolError("invalid", `\`dir\` must be a relative path under ${repo.config.knowledge_root}/ without . or .. segments`);
        if (p.kind === "owner_mismatch") {
          // Name the directory the page would go in (a service gets its own directory under
          // it), the team its rule gives it to, and the prefix that was tried there.
          const { assigned, path } = mismatch ?? p;
          const where = args.type === "service" && args.dir === undefined ? posix.dirname(posix.dirname(path)) : posix.dirname(path);
          const org = repo.config.github.org;
          throw new ToolError(
            "invalid",
            `CODEOWNERS ${assigned ? `assigns @${org}/${assigned}` : "assigns no single team"} there (${where}/) and doesn't give @${org}/${args.owner_team} \`${where}/${teamPrefix}-*\`; give a \`dir\` that @${org}/${args.owner_team} owns`,
          );
        }
        throw new ToolError("invalid", p.kind === "invalid" ? `the page would not lint: ${p.issues.join("; ")}` : "ADRs are written by hand");
      }
      try {
        const pr = await openPagePr(gh, {
          repo: repoSlug,
          baseBranch: base,
          verb: "draft",
          pageId: built.id,
          path: built.path,
          create: true,
          transform: () => built.content,
          commitMessage: `docs(${built.id}): draft\n\n${args.reason.trim()}`,
          title: `Draft: ${args.title}`,
          body: [
            `**New page:** \`${built.id}\` (${built.path}), owned by @${repo.config.github.org}/${args.owner_team}${acl === ACL_INTERNAL ? "" : `, visible to @${repo.config.github.org}/${acl}`}`,
            "",
            "**Reason given:**",
            "",
            args.reason.trim(),
            ...(source ? ["", `**Source:** <${source}>`] : []),
            "",
            `_Opened by Docsworth \`draft_page\` on behalf of @${who.login}. The page is \`status: draft\`, so it can't be cited until its owners make it canonical. Rename its id and file before merging if you like._`,
          ].join("\n"),
          draft: args.draft ?? true,
        });
        return { id: built.id, path: built.path, pr_url: pr.url, pr_number: pr.number, branch: pr.branch };
      } catch (err) {
        if (err instanceof WriteError && err.message === `${built.path} already exists on ${base}`) continue;
        throw err;
      }
    }
    throw new ToolError("unavailable", "couldn't find a free name for the new page; try again");
  }

  async verify(args: { id: string }) {
    const { who, gh, repoSlug, page, base } = await this.writeContext("verify", args.id);
    if (!who.teams.has(page.owner_team.toLowerCase()))
      throw new ToolError("forbidden", `only members of @${this.repo.config.github.org}/${page.owner_team} can verify \`${page.id}\``);
    const today = formatDate(utcToday(this.now()));
    const pr = await openPr(gh, {
      repo: repoSlug,
      baseBranch: base,
      verb: "verify",
      pageId: page.id,
      path: page.path,
      transform: (current) => setLastVerified(current, today),
      commitMessage: `docs(${page.id}): verified ${today}`,
      title: `Verify: ${page.title} (${today})`,
      body: `@${who.login} (@${this.repo.config.github.org}/${page.owner_team}) verified \`${page.id}\` on ${today} via Docsworth \`verify\`.`,
    });
    return { pr_url: pr.url, pr_number: pr.number, branch: pr.branch, last_verified: today };
  }

  /**
   * A PR Docsworth opened, as the caller may see it (`check_pr`). Its own files decide which
   * pages it touches, never its branch name, which anyone with push can choose: each must be
   * a page the caller can see on the default branch where it's there, and as the head has it.
   * From the PR on, every refusal is the not_found an unknown number gets, and nothing is
   * tainted until the answer is ready, so a hidden page's PR can't be told from no PR.
   */
  async checkPr(args: { pr_number: number }): Promise<CheckPrResult> {
    const who = await this.identity.get();
    this.permit("check_pr", who);
    const gh = this.identity.github;
    const repoSlug = this.current().config.github.repo;
    if (who.mode !== "github" || !gh || !repoSlug) throw new ToolError("unavailable", "check_pr needs github.repo in .knowledge/config.yaml and a GitHub token");
    const n = args.pr_number;
    if (!Number.isInteger(n) || n < 1 || n > 1e9) throw new ToolError("invalid", "`pr_number` must be a whole number from 1 to 1000000000");
    const base = await this.baseBranch(gh, repoSlug);
    const notFound = () => new ToolError("not_found", `no Docsworth pull request #${n}`);

    let pr: PullDetail;
    try {
      pr = await gh.getPull(repoSlug, n);
    } catch (err) {
      if (err instanceof GitHubError && err.status === 404) throw notFound();
      // A token without Pull requests: read gets this for every number, so it says nothing about one.
      if (err instanceof GitHubError && err.status === 403 && !err.rateLimited && !err.headers?.has("x-github-sso"))
        throw new ToolError("unavailable", `your token can't read pull requests in ${repoSlug}: grant it Pull requests: read`);
      throw err;
    }

    try {
      return await this.inspectPr(gh, repoSlug, base, pr, who, notFound);
    } catch (err) {
      if (err instanceof ToolError) throw err;
      // Refused past this point (a blob the token can't read, a gitlink's commit, one too
      // large): the same not_found, or it would answer only for PRs that got this far.
      if (err instanceof BlobTooLargeError) throw notFound();
      if (err instanceof GitHubError && err.status >= 400 && err.status < 500 && !err.rateLimited && !err.headers?.has("x-github-sso")) throw notFound();
      // Anything else gets a fixed message: GitHub's names the API path, and a blob's path is
      // the hidden page's content hash. A fault here is logged, not shown.
      if (!(err instanceof GitHubError)) process.stderr.write(`docsworth: check_pr: ${(err as Error)?.stack ?? String(err)}\n`);
      const wait = err instanceof GitHubError && err.rateLimited && err.retryAfter !== null ? ` (retry in ${err.retryAfter} s)` : "";
      throw new ToolError("unavailable", `GitHub didn't answer while checking #${n}; try again${wait}`);
    }
  }

  private async inspectPr(gh: GitHubClient, repoSlug: string, base: string, pr: PullDetail, who: Identity, notFound: () => ToolError): Promise<CheckPrResult> {
    const n = pr.number;
    // Docsworth's shape: from this repo (a fork's head repo differs; a deleted fork's is null),
    // a branch named as openPagePr names them, into the default branch, a few files.
    if (!pr.head.repo || pr.head.repo.id !== pr.base.repo.id) throw notFound();
    const kind = DOCSWORTH_BRANCH.exec(pr.head.ref)?.[1] as CheckPrResult["kind"] | undefined;
    if (!kind || pr.base.ref !== base) throw notFound();
    if (!(pr.changed_files >= 1 && pr.changed_files <= MAX_PR_FILES)) throw notFound();
    // One page, not paginated: a push between the two calls can't grow it past the cap.
    const { files, more } = await gh.listPullFiles(repoSlug, n, MAX_PR_FILES + 1);
    if (more || files.length < 1 || files.length > MAX_PR_FILES) throw notFound();

    const repo = this.current();
    const root = repo.config.knowledge_root;
    const visible = new Map(visiblePages(repo, who).map((p) => [p.path, p]));
    const invalid = new Set(repo.invalid.map((p) => p.path));
    const pages: PrPage[] = [];
    const acls: string[] = [];
    for (const f of files) {
      // Docsworth only adds or modifies a page; a removal, rename or copy is someone else's.
      if (f.status !== "added" && f.status !== "modified") throw notFound();
      const segments = f.filename.split("/");
      if (!f.filename.startsWith(`${root}/`) || !f.filename.endsWith(".md") || segments.some((s) => s === "" || s === "." || s === "..")) throw notFound();
      // The default branch, through visiblePages: a modified page must be one the caller sees;
      // an added path must not be an invalid page (no trustworthy ACL), nor a page they can't see.
      const seen = visible.get(f.filename);
      if (f.status === "modified" && !seen) throw notFound();
      if (f.status === "added" && (invalid.has(f.filename) || (repo.byPath.has(f.filename) && !seen))) throw notFound();
      // The head, by blob sha (no path lookup to follow), through the loader's own parser.
      if (!/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/.test(f.sha)) throw notFound();
      const head = parsePage(f.filename, await gh.getBlob(repoSlug, f.sha, MAX_PAGE_BYTES));
      if (!isPage(head) || !canSee(head, who)) throw notFound();
      if (seen && head.id !== seen.id) throw notFound();
      const from = seen ?? head;
      pages.push({ id: from.id, title: this.titleOf(from, who), path: f.filename, owner_team: from.owner_team, change: f.status, on_default: Boolean(seen) });
      acls.push(head.acl, ...(seen ? [seen.acl] : []));
    }

    // The latest decision per reviewer; a dismissal clears it, a comment isn't one.
    const latest = new Map<number, string>();
    for (const r of await gh.listPullReviews(repoSlug, n)) {
      if (!r.user) continue;
      if (r.state === "APPROVED" || r.state === "CHANGES_REQUESTED") latest.set(r.user.id, r.state);
      else if (r.state === "DISMISSED") latest.delete(r.user.id);
    }
    const reviews = {
      approved: [...latest.values()].filter((s) => s === "APPROVED").length,
      changes_requested: [...latest.values()].filter((s) => s === "CHANGES_REQUESTED").length,
    };

    const state = pr.merged_at ? "merged" : pr.state === "closed" ? "closed" : "open";
    const owners = [...new Set(pages.map((p) => `@${repo.config.github.org}/${p.owner_team}`))].join(", ");
    const note =
      state === "merged"
        ? "Merged: the change is on the default branch."
        : state === "closed"
          ? "Closed without merging: the change wasn't made."
          : pr.draft
            ? `Still a draft: it isn't up for review by ${owners} yet, and the default branch is unchanged.`
            : `Open and waiting for review by ${owners}; the default branch is unchanged.${reviews.changes_requested ? " Changes were requested: read the review on the PR before proposing again." : ""}`;

    // Only now, with every check passed: a refusal above leaves the session as it was.
    this.taint(acls.map((acl) => ({ acl })));
    return {
      pr_number: n,
      pr_url: pr.html_url,
      kind,
      state,
      draft: Boolean(pr.draft),
      merged_at: pr.merged_at,
      closed_at: pr.closed_at,
      updated_at: pr.updated_at,
      reviews,
      pages,
      note,
    };
  }
}
