import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, mkdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, posix } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { Worker } from "node:worker_threads";
import { canSee, type Identity, redactLinks, RESTRICTED, visibleMirror, visiblePages } from "./acl.js";
import { stateDir } from "./audit-log.js";
import { type MirrorPage, redactHiddenLinks, redactMirror, servedMirror, stillOwned } from "./mirror-view.js";
import { CODEOWNERS_LOCATIONS, resolveTeamOwner } from "./codeowners.js";
import { CONFIG_PATH, type Config, loadConfig, parseConfig } from "./config.js";
import { formatDate, utcToday } from "./duration.js";
import { pageStatus } from "./gate.js";
import { polishChanges, polishSummary } from "./polish.js";
import { MIRRORED_NOTE, NOT_CITABLE_NOTE, PENDING_NOTE, WITHHELD_BY_POLICY_NOTE, WITHHELD_NOTE } from "./mcp/text.js";
import { DRAFT_NUMBERS, draftSlug, flatIndex, numbered } from "./draft-name.js";
import { addTakenOnGitHub, idHeldOnDisk, isTaken, NameTaken, takenInRepo } from "./draft-taken.js";
import { buildNewPage, NEW_PAGE_PREFIX, type NewPageProblem, type NewPageType, slugify } from "./new-page.js";
import { type Policy, toolRefusal } from "./policy.js";
import { toolSpec, WRITE_TOOLS } from "./tool-registry.js";
import { assetsDir, attachmentOwner, type AttachmentType, ownsAttachment, besidePages, checkAttachment, MAX_ATTACHMENT_BYTES, MAX_ATTACHMENTS, MAX_ATTACHMENTS_TOTAL, MIME, readAttachment, sniff, typeOfPath } from "./attachments.js";
import { BlobTooLargeError, decodeContent, type GitHubClient, GitHubError, type GitTreeEntry, type PullDetail, type PullFile, type PullListed } from "./github.js";
import { checkDestination, linkingPages, linksTo, planMoves, rewriteLinks, type Rewrite, writeSegment } from "./move.js";
import { EXTERNAL, linkPath, pageLinks } from "./links.js";
import { extractHeadings, extractLinks, isPage, loadRepo, type Page, pagesStamp, parsePage, type Repo, resolveLink, served, servedCopy } from "./repo.js";
import { COPIES_DIR, copiesStamp, copyBlobs, copyNow } from "./verified-copies.js";
import { ACL_INTERNAL, PAGE_TYPES, type PageType, type Source } from "./schema.js";
import { frontmatterSpan, splitFrontmatter } from "./frontmatter.js";
import { marksIn, pageSections, parseQuery, plainText, SearchIndex, snippet, snippetAround } from "./search.js";
import { checkSources, codeSpan, type Pin, type PinChange, type PinLeft, resolvePins, SOURCE_REASONS, SourceCache, type SourceOptions, sourcesClient } from "./sources.js";
import { coAuthor, type TeamWrites, withCredit } from "./team/writes.js";
import { RepoChanged } from "./errors.js";
import { goneFiles } from "./freshness.js";
import { GIT, type GitRunner } from "./git.js";
import { changedPaths, checkoutOf, datesOr, type FileCommit, fileLog, listTree, noHistory, overlayAt, readBlobs, versionOf } from "./history.js";
import { historyGit, LockBusy, oversizedIn, StoreError } from "./store.js";
import { listStale, type StaleEntry } from "./stale.js";
import { PIN_CHANGED, type Rewritten, verified } from "./verify-pages.js";
import {
  applyEdits,
  assertProtectedFieldsUnchanged,
  checkFields,
  DOCSWORTH_BRANCH,
  type Edit,
  EMPTY_CHANGE,
  type FieldChanges,
  type FileChange,
  gitBlobSha,
  isDraftBranch,
  isOneLine,
  isProposeBranch,
  PrUpdateError,
  recordsAreDefault,
  recordVerification,
  replaceBody,
  setFields,
  updatePr,
  WriteError,
} from "./writes.js";
import { changedOnDisk, type CopyOp, FolderLander, FolderRefusal, type FileRequest, GitHubLander, GitHubTree, type LandChangeRequest, type Landed, type Lander, pageVersion, type RepoTree } from "./landing.js";
import { CANONICAL_BY_VERIFY, draftRule } from "./local-writes.js";
import {
  fetchRecords,
  parseRecord,
  RECORD_FORMAT,
  recordCounts,
  RECORDS_BRANCH,
  recordPath,
  type RecordPin,
  recordsRef,
  recordsStamp,
  type Remembered,
  serializeRecord,
  type VerificationRecord,
} from "./verifications.js";

export type ToolErrorCode = "not_found" | "forbidden" | "invalid" | "unavailable";

/** How many times ownPr waits (0.5 s, 1 s, … more each time: about 7.5 s in all) for a PR's head to be its branch's. */
const OWN_PR_WAITS = 5;
/** A Docsworth PR touches one page; a few more is someone's push, and still checked file by file. */
const MAX_PR_FILES = 20;

/**
 * How much of a blob's JSON (ui_attachment at a PR's head) is read: the base64 of the largest file
 * taken, which GitHub writes in lines of 60, each ended by a newline that JSON escapes (62 for 60),
 * and room for the rest. The file's own 5 MiB is checked on its decoded bytes.
 */
const BLOB_JSON_CAP = Math.ceil(((MAX_ATTACHMENT_BYTES * 4) / 3) * (62 / 60)) + 64 * 1024;

/**
 * Whether a PR has Docsworth's shape, and which kind: from this repo (a fork's head repo differs;
 * a deleted fork's is null), a branch named as openPagePr names them, into the default branch.
 * Only the shape: anyone with push can name a branch so, so its files say which pages it touches.
 */
function docsworthKind(pr: Pick<PullDetail, "head" | "base">, base: string): CheckPrResult["kind"] | null {
  if (!pr.head.repo || pr.head.repo.id !== pr.base.repo.id || pr.base.ref !== base) return null;
  return (DOCSWORTH_BRANCH.exec(pr.head.ref)?.[1] as CheckPrResult["kind"] | undefined) ?? null;
}

/**
 * Open PRs' files by repo, number, head commit and the base branch's tip, for ui_page_prs. A PR's
 * files are its head against where it meets the base, so both commits name them: a merge into
 * the base can change them without touching the head. Null for a PR with more than MAX_PR_FILES
 * files, which isn't Docsworth's. Kept to the last PR_FILES_KEPT read.
 */
const prFiles = new Map<string, readonly PullFile[] | null>();
const PR_FILES_KEPT = 500;
/** For tests: start each with nothing read, since PR numbers and commits repeat between fakes. */
export function forgetPrFiles(): void {
  prFiles.clear();
}
/** No page is near this; a head blob past it is refused unread. */
const MAX_PAGE_BYTES = 1024 * 1024;

/** One page a PR touches, as `check_pr` shows it. */
export interface PrPage {
  id: string;
  title: string;
  path: string;
  owner_team: string;
  /** `moved` names the old path in `from`; `attached` is a page whose own `.assets/` the PR changes, and nothing else of it. */
  change: "added" | "modified" | "moved" | "attached";
  from?: string;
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
  /** An open verify PR only: merging it now would make citable text its verifier didn't read (`verifyOutdated`). */
  outdated?: boolean;
}
const count = (text: string, needle: string) => text.split(needle).length - 1;

/**
 * A draft's verify PR's commit message: what it did, and the blobs of the page as its verifier read it
 * and as verify wrote it, which a rebase or an amend keeps (`verifyOutdated` reads them back).
 */
export const verifyCommitMessage = (id: string, today: string, read: string, wrote: string) =>
  `docs(${id}): verified ${today}\n\nDocsworth-Read-Blob: ${read}\nDocsworth-Wrote-Blob: ${wrote}`;
/** The blobs a commit's message records (`verifyCommitMessage`): each, if it's there. */
function verifyRecord(message: string): { read?: string; wrote?: string } {
  const blob = (name: string) => new RegExp(`^Docsworth-${name}-Blob: ([0-9a-f]{40}(?:[0-9a-f]{24})?)$`, "m").exec(message)?.[1];
  return { read: blob("Read"), wrote: blob("Wrote") };
}

/** Whether `text` parses as `p` itself: the same id, owner and audience, as a write requires of the file it changes. */
function samePage(text: string | undefined, p: Pick<Page, "id" | "path" | "owner_team" | "acl">): boolean {
  const parsed = text === undefined ? null : parsePage(p.path, text);
  return Boolean(parsed && isPage(parsed) && parsed.id === p.id && parsed.owner_team === p.owner_team && parsed.acl === p.acl);
}

/**
 * A write's refusal when the file where it lands isn't the page resolved here: the same whatever
 * differs. On GitHub the checkout is behind the default branch; locally the disk changed (R7).
 */
const stalePage = (p: Pick<Page, "id">, lander: Pick<Lander, "kind" | "base">) =>
  new ToolError("unavailable", lander.kind === "folder" ? changedOnDisk(p.id) : `\`${p.id}\` on ${lander.base} no longer matches the server's checkout; update the checkout, then try again`);

/** Local mode has no pull requests to add a change to. */
const NO_PRS = "there are no pull requests in local mode";

/** Did the draft rule make this write a canonical page's change that waits: canonical before, a draft after? */
const keepsVerified = (before: string, after: string) => statusOf(before) === "canonical" && statusOf(after) === "draft";

/** What a write that kept a page's verified copy says (local mode): who makes the change cited, and that the verified version is cited meanwhile. */
const waitingNote = (page: Pick<Page, "id" | "path" | "owner_team">) =>
  `\`${page.id}\` is a draft until a person on its owning team (${page.owner_team}) verifies this change, in the web app or with \`docsworth verify ${pathArg(page.path)}\`; until then agents are answered from its last verified version, which stays citable.`;

/** A page's `status` as its text says it, or null. */
const statusOf = (text: string): string | null => {
  const status = splitFrontmatter(text, { quiet: true }).data?.status;
  return typeof status === "string" ? status : null;
};

/**
 * One file's write, where `lander` lands it, with a change that leaves the file as it is said as
 * `invalid`: it's the caller's change, and as a bare WriteError it reached MCP clients as an
 * internal error.
 */
const landFile = (lander: Lander, req: FileRequest) => lander.landFile(req).catch(landingError);

/** The same for a change of several files. */
const landChange = (lander: Lander, req: LandChangeRequest) => lander.landChange(req).catch(landingError);

/** How a lander's refusal reaches the caller: the folder's with its code, its lock's as `unavailable`. */
function landingError(err: unknown): never {
  if (err instanceof WriteError && err.message === EMPTY_CHANGE) throw new ToolError("invalid", EMPTY_CHANGE);
  if (err instanceof FolderRefusal) throw new ToolError(err.code, err.message);
  if (err instanceof LockBusy || err instanceof StoreError) throw new ToolError("unavailable", err.message);
  throw err;
}

/**
 * A write's answer is one of two kinds: a pull request opened (GitHub), or the folder changed (local
 * mode). Each kind's type names the other's fields as absent, so a caller reads either off the
 * answer, as from a union of literals.
 */
/** A draft PR of the caller's that a page can be added to (`ownDraftPr`): its head as read, and the pages it adds. */
type OwnDraftPr = { number: number; url: string; branch: string; head: string; paths: string[]; ids: string[] };
type PrAnswer = { pr_url: string; pr_number: number; branch: string; note?: string; applied?: undefined; history?: undefined };
type AppliedAnswer = { applied: true; status: string | null; history: string | null; pr_url?: undefined; pr_number?: undefined; branch?: undefined; note?: undefined };

/** A pull request's answer, as the write tools have always given it, with a note where there's one. */
const prAnswer = (landed: Landed): PrAnswer => {
  if (landed.kind !== "pr") throw new Error("a pull request was expected");
  return { pr_url: landed.url, pr_number: landed.number, branch: landed.branch, ...(landed.note ? { note: landed.note } : {}) };
};

/** The folder's answer (R8): the status the page has after the write, and the history's commit, if it keeps one. */
const appliedAnswer = (landed: Landed, status: string | null): AppliedAnswer => {
  if (landed.kind !== "applied") throw new Error("a folder's write was expected");
  return { applied: true, status, history: landed.history };
};

/** What a write to a page has once it's allowed: who, the page, and where the write lands. */
interface WriteContext {
  who: Identity;
  page: Page;
  lander: Lander;
}

/** An upload as `propose_edit` will commit it: checked, metadata stripped. */
interface Upload {
  name: string;
  bytes: Buffer;
}

/** What `propose_edit` takes to change a page's text (applyProposal). */
interface ProposalText {
  edits?: Edit[];
  body?: string;
  content?: string;
  append?: string;
  polish?: boolean;
}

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
  /** Local mode: the person's own local.yaml, named when a write needs a team they're not on. */
  localFile?(): string | null;
}

/** A repo-relative path as one shell word for a command's argument: `./` before a leading `-`, so it isn't read as an option; quoted unless plain. */
const pathArg = (path: string) => {
  const s = path.startsWith("-") ? `./${path}` : path;
  return /^[\w./@%+=:,-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`;
};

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
  /**
   * Local mode, agents' tools: a change to this page waits for its owning team to verify it, and
   * this is the version they last verified (its verified copy), answered from meanwhile.
   */
  pending?: true;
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
  /** A page answered from its verified copy (`pending`), with `include_stale`: the file's text, the change that waits, never citable. */
  draft_content?: string;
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

/** How many recently changed pages the overview lists. */
export const RECENT_SHOWN = 10;
/** The most commits of a page `ui_history` lists, and the window a `commit` must be in. */
export const HISTORY_WINDOW = 100;
/** How many of a page's versions `ui_history` reads at a time. */
const HISTORY_BATCH = 8;
/** Past this many pages changed between a commit and today, a version from it isn't shown. */
export const HISTORY_OVERLAY_MAX = 500;
/** GitHub requests one look at a page's sources may make, retries included. */
export const UI_SOURCE_BUDGET = 200;
const SHA = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;
/** What `ui_pages` filters by: a status, or a review state. */
export const UI_STATUSES: readonly string[] = ["canonical", "draft", "deprecated", "overdue", "due_soon"];
export const UI_SORTS: readonly string[] = ["title", "changed", "due"];
/** A side of a change that isn't shown: one value whatever the reason, so none can be told apart. */
const WITHHELD = { withheld: true } as const;
const ABSENT = { absent: true } as const;

/** Reads of sources kept across sessions, per GitHub user: what a token can read is that token's. */
const SOURCE_CACHES = new Map<string, SourceCache>();
const SOURCE_CACHES_KEPT = 32;
function sourceCacheFor(key: string): SourceCache {
  let cache = SOURCE_CACHES.get(key);
  if (!cache) {
    SOURCE_CACHES.set(key, (cache = new SourceCache()));
    while (SOURCE_CACHES.size > SOURCE_CACHES_KEPT) SOURCE_CACHES.delete(SOURCE_CACHES.keys().next().value!);
  }
  return cache;
}

/** Forgets every caller's kept source reads (tests: fake repositories reuse their commit ids). */
export function resetSourceCaches(): void {
  SOURCE_CACHES.clear();
}

/** A draft_page body's limit, and how many names it tries that turn out taken as it writes (a race). */
export const DRAFT_MAX_CHARS = 512 * 1024;
export const DRAFT_NAME_ATTEMPTS = 3;

/** At most this many mirrored pages per search: context, not a second result list. */
export const MIRROR_LIMIT = 3;

/** A people's search result links to the heading it matched under only among a page's first this many. */
export const MAX_LINKED_HEADINGS = 100;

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
type Snapshot = { commit: string | null; dirty: boolean | null; content_sha256: string; records: string | null; records_pending?: string[] };

/**
 * One load of the repo: the pages, their search index and the served mirror. Never changed
 * after it is built, except three caches filled on first use: the mirror's views and the
 * titles as shown (each per audience), and the snapshot. A reload builds a new one, so a call
 * that took this one keeps a consistent view.
 */
interface Loaded {
  readonly repo: Repo;
  /** People's index: every page as its file is. */
  readonly index: SearchIndex;
  /** Agents' index: each page as `served` gives it (a draft's verified copy); `index` itself when no copy is served. */
  readonly agentIndex: SearchIndex;
  readonly mirror: MirrorPage[];
  /** Keyed by audience (repo access and teams), so services with any identity can share it. */
  readonly mirrorViews: Map<string, MirrorView>;
  /** Each page's title as an audience is shown it, by the same key: a listing names them all. */
  readonly titles: Map<string, WeakMap<Page, string>>;
  /** The teams each page's title names where an audience is shown it (`teamsNamed`), by the same key. */
  readonly titleTeams: Map<string, WeakMap<Page, string[]>>;
  /** mtimes of the non-page inputs (config, CODEOWNERS) it was built from, and the records ref's stamp. */
  readonly inputs: string;
  /** The UTC day it was built on (YYYY-MM-DD): records are judged by it. */
  readonly day: string;
  /** The pages' stamp (pagesStamp), taken before they were read. */
  readonly pages: string;
  /** Local mode: the verified copies' stamp (copiesStamp), taken before they were read; "" otherwise. */
  readonly copies: string;
  snap: Snapshot | null;
}

/** Loads in a row that saw the pages or copies change while they read them, before one is kept as it is. */
const UNSETTLED_RELOADS = 3;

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

  /** Loads in a row that served no copy for a change seen while they read (`copiesUnsettled`). */
  private unsettled = 0;
  /** Records this server wrote, by the records-branch commit each write made, until the clone's ref contains it. */
  private readonly remembered = new Map<string, Remembered>();
  /** Run between the records stamp and reading the ref (tests). */
  afterRecordsStamp: (() => void) | null = null;
  /** Run after a load reads the pages, before the copies (tests). */
  afterPages: (() => void) | null = null;
  /** Each page's record write in progress, by id: the next waits for it (`writeRecordOf`). */
  private readonly writing = new Map<string, Promise<void>>();

  /**
   * `positions`: the index keeps each page's words in order, for people's phrases (`docsworth
   * serve`). `now`: the clock verification records are judged by (a record dated after its day
   * doesn't count); the service's own, or the real one.
   */
  /**
   * `pin` (team mode): the GitHub repository and org people are checked against. A config that
   * names others is never loaded: every call refuses until it names them again or the server
   * restarts, so no identity proven on one repository answers for another.
   */
  constructor(
    private readonly root: string,
    private readonly opts: { positions?: boolean; now?: () => Date; pin?: { repo: string; org: string } } = {},
  ) {}

  private now(): Date {
    return this.opts.now ? this.opts.now() : new Date();
  }

  /**
   * A record this server just wrote: counted from the next load on, before any fetch brings it
   * to the clone, and until the clone's records ref contains `written`.
   */
  remember(record: VerificationRecord, written: string): void {
    // A later write supersedes an earlier one for its page: it was built on the branch after it.
    for (const [w, r] of this.remembered) if (r.record.id === record.id) this.remembered.delete(w);
    this.remembered.set(written, { record, written });
    this.dirty = true;
  }

  /**
   * Run `write` once every write of page `id`'s record this loader's services started before it
   * has finished, failed or not: so they're written, and remembered, in one order, the last one
   * written remembered last.
   */
  writeRecordOf<T>(id: string, write: () => Promise<T>): Promise<T> {
    const run = (this.writing.get(id) ?? Promise.resolve()).then(write);
    const done = run.then(
      () => {},
      () => {},
    );
    this.writing.set(id, done);
    void done.then(() => {
      if (this.writing.get(id) === done) this.writing.delete(id);
    });
    return run;
  }

  /** The current load: the same object until a change is seen, then a new one, built once. */
  current(): Loaded {
    if (!this.loaded || this.dirty || this.inputsStamp(this.loaded.repo) !== this.loaded.inputs || this.copiesMoved(this.loaded) || this.missed(this.loaded) || this.dayCame(this.loaded)) this.load();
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

  /**
   * While watching, at most every WATCH_SWEEP_MS: has a page changed that the watcher missed, or
   * has the records ref, or the remote it's read from, moved where no stamp shows it (a remote
   * changed in an included or worktree config file)?
   */
  private missed(loaded: Loaded): boolean {
    if (!this.watching || Date.now() - this.swept < WATCH_SWEEP_MS) return false;
    this.swept = Date.now();
    if (pagesStamp(this.root, loaded.repo.config) !== loaded.pages) return true;
    const was = loaded.repo.records;
    if (!was?.commonDir) return false;
    const now = recordsRef(this.root, loaded.repo.config.github.repo);
    return now !== null && (now.remote !== was.remote || now.commit !== was.commit);
  }

  /**
   * Local mode: has a verified copy been added, written, re-permissioned or removed since the load
   * stamped them, or did the load see one change while it read (bounded, so a folder that keeps
   * changing is answered from a load that serves no copy, closed, until the next change)? Copies
   * live outside the watched knowledge root, so they're stat'ed per call, as config is.
   */
  private copiesMoved(loaded: Loaded): boolean {
    if (loaded.repo.config.github.repo) return false;
    if (loaded.repo.copiesUnsettled && this.unsettled < UNSETTLED_RELOADS) return true;
    return copiesStamp(this.root).stamp !== loaded.copies;
  }

  /** A record set aside for its date may count once the UTC day has changed. */
  private dayCame(loaded: Loaded): boolean {
    return Boolean(loaded.repo.records?.futureIgnored) && formatDate(utcToday(this.now())) !== loaded.day;
  }

  private load(): void {
    // Stamped before the pages are read, so a page written while they are read differs from it.
    const config = loadConfig(this.root);
    const pin = this.opts.pin;
    if (pin && (config.github.repo?.toLowerCase() !== pin.repo.toLowerCase() || config.github.org !== pin.org))
      throw new RepoChanged(
        `.knowledge/config.yaml now names ${config.github.repo ?? "no GitHub repository"} in ${config.github.org}, not ${pin.repo} in ${pin.org}, which this server checks people against: restart it to serve the new one`,
      );
    const copies = config.github.repo ? "" : copiesStamp(this.root).stamp;
    const pages = pagesStamp(this.root, config);
    this.swept = Date.now();
    const now = this.now();
    const repo = loadRepo(this.root, config, {
      now,
      remembered: [...this.remembered.values()],
      afterStamp: this.afterRecordsStamp ?? undefined,
      ...(config.github.repo ? {} : { stamps: { pages, copies }, afterPages: this.afterPages ?? undefined }),
    });
    this.unsettled = repo.copiesUnsettled ? this.unsettled + 1 : 0;
    for (const written of repo.records?.contained ?? []) this.remembered.delete(written);
    // Index bodies with links to non-internal pages already redacted, so a team page's
    // title in a public page's link text can't surface through ranking or snippets.
    const publicView: Identity = { mode: "local", login: null, teams: new Set(), repoAccess: true, canWrite: false };
    const mirror = repo.config.mirror.serve ? servedMirror(this.root, repo.config.mirror.out_dir) : [];
    // Links to mirrored pages outside the public view are redacted from the index too.
    const teamMirror = mirror.filter((m) => !canSee(m, publicView));
    const entry = (p: Page) => {
      const redact = (text: string) => redactHiddenLinks(redactLinks(text, p.path, repo, publicView), teamMirror, RESTRICTED);
      const body = redact(p.body);
      // The title, the description and the headings as the body: a link in them to a hidden
      // page ranks nothing. The headings are read from the redacted body.
      return { title: redact(p.title), headings: extractHeadings(body), description: p.description && redact(p.description), body, keywords: [p.id, ...(p.applies_to ?? [])] };
    };
    const index = new SearchIndex(repo.pages.map(entry), { positions: this.opts.positions });
    // Agents are answered from a draft's verified copy, so they search its text, in the same order,
    // so a hit's index is the page's either way. A second index only while a copy is served.
    const agentIndex = repo.verified?.size ? new SearchIndex(repo.pages.map((p) => entry(served(repo, p))), { positions: this.opts.positions }) : index;
    // The snapshot is recomputed on first use, so it always names what is being served.
    // The records' stamp is the one taken before the ref was read: a move after it shows as a change.
    this.loaded = { repo, index, agentIndex, mirror, mirrorViews: new Map(), titles: new Map(), titleTeams: new Map(), inputs: this.inputsStamp(repo, repo.records?.stamp ?? ""), day: formatDate(utcToday(now)), pages, copies, snap: null };
    this.dirty = false;
    this.loads++;
    this.onLoad?.();
    // Config may have moved the knowledge root: follow it.
    if (this.watching && this.watchedDir !== join(this.root, repo.config.knowledge_root)) this.follow(repo);
  }

  /**
   * Config and CODEOWNERS live outside the watched knowledge root; stat them per call. So do the
   * files that say the records ref moved (`recordsStamp`): `records`, the stamp a load took
   * before it read the ref, in place of a fresh one.
   */
  private inputsStamp(repo: Repo, records?: string): string {
    const stamp = (abs: string) => {
      try {
        return statSync(abs).mtimeMs;
      } catch {
        return 0;
      }
    };
    // A mirror run rewrites its ownership records, so their directory's mtime changes.
    const mirror = repo.config.mirror.serve ? [stamp(join(stateDir(this.root), "mirror"))] : [];
    const at = repo.records;
    const refs = records ?? (at?.commonDir ? recordsStamp(at.commonDir, at.remote) : "");
    return [...[CONFIG_PATH, ...CODEOWNERS_LOCATIONS].map((rel) => stamp(join(this.root, rel))), ...mirror, refs].join("|");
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
  /** Where this service is reached: `http` for the web app's sessions (`docsworth serve`), else `stdio` (agents). createMcpServer sets it. */
  surface: "stdio" | "http" = "stdio";
  /** Tests: run inside the folder's lock as a change of several files is built (local mode). */
  beforeBuild: (() => void) | null = null;
  /** Tests: run as `draft_page` adds a page to a draft PR, after its head was read and before it moves. */
  beforeDraftAdd: (() => void) | null = null;
  /** Tests: after each file a folder write writes (`FolderLander`'s `onWritten`). */
  folderWritten: ((path: string) => void) | null = null;
  private readonly loader: RepoLoader;
  /** A loader this service made is its own to close; a shared one belongs to its owner. */
  private readonly ownsLoader: boolean;
  private loaded!: Loaded;
  private repo!: Repo;
  private index!: SearchIndex;
  /** Agents' search: drafts with a verified copy as the copy. */
  private agentIndex!: SearchIndex;
  private defaultBranch: string | null = null;

  /** Mirrored pages, when mirror.serve is on; one search index per audience (views). */
  private mirror: MirrorPage[] = [];
  private mirrorViews!: Map<string, MirrorView>;

  /** Team ACLs whose content this session has seen (write-path taint check). */
  private readonly tainted = new Set<string>();

  /** How git is read (replaced in tests, to pause a call at its await). */
  private git: GitRunner = GIT;

  /**
   * How this read sees history, decided now: a checkout's own git, the folder's hidden store
   * (snapshotted first, so its head is the disk) in local mode outside git, or a runner that says
   * why there's none. Every history read asks, so a folder that gains or loses a checkout follows.
   */
  private history(): Promise<GitRunner> {
    return historyGit(this.git, this.root, this.current().config);
  }
  
  /** How the records branch is fetched after a verify (replaced in tests). */
  private fetchRecords: (root: string, remote: string) => Promise<boolean> = fetchRecords;

  /** How ownPr waits for GitHub to catch a PR up with its branch (replaced in tests). */
  private sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

  /**
   * `loader`: a load shared with other services (`docsworth serve`'s sessions); else its own.
   * `team`: team mode, where the person writes through the server's account (`identity.github`).
   */
  constructor(
    private readonly root: string,
    private readonly identity: IdentitySource,
    private readonly now: () => Date = () => new Date(),
    loader?: RepoLoader,
    private readonly team?: TeamWrites,
  ) {
    this.ownsLoader = !loader;
    this.loader = loader ?? new RepoLoader(root, { now });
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
    this.agentIndex = loaded.agentIndex;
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
    // Local mode: what agents are answered from in a draft's place, by its page.
    for (const [file, copy] of [...(repo.verified ?? [])].sort(([a], [b]) => a.path.localeCompare(b.path))) h.update(`verified\0${file.path}\0${JSON.stringify(copy)}\0`);
    const head = spawnSync("git", ["-C", this.root, "rev-parse", "HEAD"], { encoding: "utf8" });
    const watched = [repo.config.knowledge_root, CONFIG_PATH, ...CODEOWNERS_LOCATIONS, ...(repo.config.github.repo ? [] : [COPIES_DIR])];
    const status = head.status === 0 ? spawnSync("git", ["-C", this.root, "--literal-pathspecs", "status", "--porcelain", "--", ...watched], { encoding: "utf8" }) : null;
    loaded.snap = {
      commit: head.status === 0 ? head.stdout.trim() : null,
      dirty: status && status.status === 0 ? status.stdout.trim().length > 0 : null,
      content_sha256: h.digest("hex"),
      // The verification records' commit the pages' review dates were read at, when there was one,
      // and the records this server wrote that the clone doesn't have yet, which it serves too.
      records: repo.records?.commit ?? null,
      ...(repo.records?.pending.length ? { records_pending: [...repo.records.pending] } : {}),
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

  /** Whether this is local mode (no github.repo): writes land in the folder, and agents are told so. */
  localMode(): boolean {
    return !this.current().config.github.repo;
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

  /**
   * A page as every listing shows it to `who`: its title as they may see it (`titleOf`). `file`:
   * the page as its file is, when `page` is what agents are answered from (`served`): a verified
   * copy in its place says `pending`.
   */
  private summary(page: Page, who: Identity, file: Page = page): PageSummary {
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
      ...(page !== file ? { pending: true as const } : {}),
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

  /**
   * Taint for pages a listing names by title: each page, and the teams whose pages its title, as
   * `who` is shown it, names (a title can link to a team's page that `who` sees). Only on what a
   * response returns, once it's chosen.
   */
  private taintShown(pages: Iterable<Page>, who: Identity): void {
    for (const p of pages) {
      this.taint([p]);
      this.taint(this.titleTeams(p, who).map((acl) => ({ acl })));
    }
  }

  /** The teams `page`'s title names where `who` is shown it, kept per load and audience like `titleOf`. */
  private titleTeams(page: Page, who: Identity): string[] {
    if (!who.teams.size) return [];
    const key = audience(who);
    let named = this.loaded.titleTeams.get(key);
    if (!named) this.loaded.titleTeams.set(key, (named = new WeakMap()));
    let teams = named.get(page);
    if (teams === undefined) named.set(page, (teams = this.teamsNamed(page, who, page.title, this.titleOf(page, who)).map((t) => t.acl)));
    return teams;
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
    // Agents are answered from a draft's verified copy while its change waits (local mode): its
    // type, owner and text, through the index built over them. Who may see it is the file's.
    const accept = (i: number) => {
      const p = served(repo, repo.pages[i]!);
      return (
        visible.has(repo.pages[i]!) &&
        (!args.type || p.type === args.type) &&
        (!args.owner_team || p.owner_team === args.owner_team) &&
        (!args.applies_to || (p.applies_to ?? []).includes(args.applies_to))
      );
    };

    const results: SearchResult[] = [];
    const excluded: Excluded[] = [];
    let pending = false;
    for (const hit of this.agentIndex.search(args.query, limit * 3, accept)) {
      const page = served(repo, repo.pages[hit.index]!);
      const status = pageStatus(page, repo, now);
      if (!status.citable && !includeStale) {
        if (excluded.length < 5) excluded.push({ id: page.id, title: this.titleOf(page, who), owner_team: page.owner_team, reason: status.gate_reason! });
        continue;
      }
      if (results.length >= limit) continue;
      const summary = this.summary(page, who, repo.pages[hit.index]!);
      pending ||= Boolean(summary.pending);
      results.push({
        ...summary,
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
    const notes = [...(excluded.length ? [NOT_CITABLE_NOTE] : []), ...(pending ? [PENDING_NOTE] : []), ...(mirrored.length ? [MIRRORED_NOTE] : [])];
    return { results, excluded, ...(mirrored.length ? { mirrored } : {}), ...(notes.length ? { note: notes.join(" ") } : {}), ...(asText ? { snippets: "text" as const } : {}) };
  }

  /** A page that isn't citable comes back without its text unless `include_stale` (and the policy allows it). */
  async read(args: { id: string; include_stale?: boolean }) {
    return (await this.readWith("read", args, true, false, true)).shown;
  }

  /**
   * `read` for `tool`, with what it read: the page, the caller and the repo, from the one look
   * at the repo after the only await. A caller that builds more of its answer from these
   * (ui_page's links) answers from that same look, as `read` does: a reload after it can't mix
   * in. Only an agent's `read` goes in the usage log. `alwaysText`: the page's text even when
   * it isn't citable (ui_page, the web app's view).
   */
  private async readWith(tool: string, args: { id: string; include_stale?: boolean }, usage: boolean, alwaysText: boolean, agent = false) {
    const who = await this.identity.get();
    this.permit(tool, who);
    if (typeof args.id === "string" && args.id.startsWith("mirror:")) return { kind: "mirror" as const, shown: this.readMirror(args.id, who) };
    // Resolved, and checked against `who`, as the file: then an agent's read is answered from what
    // agents are served (a draft's verified copy while its change waits), a person's from the file.
    const file = this.resolve(args.id, who);
    const repo = this.repo;
    const page = agent ? served(repo, file) : file;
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
    const pending = page !== file;
    const shown: ReadPage = {
      ...this.summary(page, who, file),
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
      ...(withText ? { content: this.pageText(page, who) } : {}),
      // The change that waits, for an agent to build on: asked for, as any text that isn't citable is.
      ...(pending && args.include_stale && !denied ? { draft_content: this.pageText(file, who) } : {}),
    };
    const notes = [...(withText ? [] : [args.include_stale && denied ? WITHHELD_BY_POLICY_NOTE : WITHHELD_NOTE]), ...(pending ? [PENDING_NOTE] : [])];
    if (notes.length) shown.note = notes.join(" ");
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
    // As agents are answered (a draft's verified copy while its change waits), at the file's path.
    const files = new Map<Page, Page>();
    const visible = visiblePages(repo, who).map((f) => {
      const p = served(repo, f);
      files.set(p, f);
      return p;
    });
    const summary = (p: Page) => this.summary(p, who, files.get(p));
    if (args.type) {
      if (!PAGE_TYPES.includes(args.type)) throw new ToolError("invalid", `unknown type \`${args.type}\``);
      const pages = visible.filter((p) => p.type === args.type);
      this.taintShown(pages, who);
      return { type: args.type, pages: pages.map(summary) };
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
    this.taintShown(inDir, who);
    return {
      path: rel,
      index: index ? summary(index) : null,
      pages: inDir.filter((p) => p !== index).map(summary),
      dirs: dirs.map((d) => (rel === "." ? d : `${rel}/${d}`)),
    };
  }

  async stale(args: { owner_team?: string } = {}): Promise<{ pages: StaleEntry[] }> {
    const who = await this.identity.get();
    this.permit("stale", who);
    const repo = this.current();
    // As agents are answered: a draft's verified copy while its change waits, its dates and title.
    const files = visiblePages(repo, who);
    const shown = new Map(files.map((f) => [f.path, served(repo, f)]));
    const pages = this.titled(listStale([...shown.values()], repo, this.now(), args.owner_team), who, shown).map((e) =>
      shown.get(e.path) !== repo.byPath.get(e.path) ? { ...e, pending: true as const } : e,
    );
    return { pages };
  }

  /**
   * Stale entries with each title as `who` may see it (`titleOf`). The page is found by its
   * path, not its id: two pages can share an id (lint refuses it, the loader keeps both), and
   * `byId` has only the first, which may be one `who` can't see.
   */
  /** `entries` titled, and the session tainted, from the pages listed (`from`, by path): the files, unless an agents' list gives what it served. */
  private titled(entries: StaleEntry[], who: Identity, from: ReadonlyMap<string, Page> = this.repo.byPath): StaleEntry[] {
    const pages = entries.map((e) => from.get(e.path)!);
    this.taintShown(pages, who);
    return entries.map((e, i) => ({ ...e, title: this.titleOf(pages[i]!, who) }));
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
    // A local mode tool isn't GitHub mode's to list (it isn't there).
    const allowed = [...WRITE_TOOLS].filter((t) => (!toolSpec(t)?.local || !config.github.repo) && !toolRefusal(config.policy, config.github.org, t, who)).sort();
    const writesOff =
      config.policy.writes === "disabled"
        ? "writes are disabled by policy (policy.writes in .knowledge/config.yaml)"
        : !config.github.repo
          ? who.mode === "local" && who.canWrite
            ? allowed.length === 0
              ? "the policy allows you none of the write tools"
              : null
            : "writes need github.repo in .knowledge/config.yaml and a GitHub token"
          : who.mode !== "github"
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
      // Where the pages are in the repository, so the app can place a page in the tree.
      knowledge_root: config.knowledge_root,
      writes: writesOff === null,
      write_tools: writesOff === null ? allowed : [],
      teams,
      ...(writesOff ? { writes_off: writesOff } : {}),
      pro: opts.pro ?? [],
      pro_commands: [...(opts.proCommands ?? [])],
    };
  }

  /**
   * Counts over the caller's visible pages, by team, with what is due soon, what is stale, what
   * changed recently, and the drafts the caller's teams own (`draftsOwned`).
   * `list_limit` keeps a big repo's overview short: the first of each list, the most pressing
   * first, with `due_soon_total` and `stale_total`. Only the pages returned are named, so only
   * those taint the session; the counts above the lists name no page.
   */
  async uiOverview(args: { list_limit?: number; recent_all?: boolean; drafts_all?: boolean } = {}) {
    const who = await this.identity.get();
    this.permit("ui_overview", who);
    const { dates, why } = await datesOr(await this.history(), this.root, this.current().config.knowledge_root);
    // The look at the repo after the last await, so a reload during the walk can't mix in.
    const repo = this.current();
    this.permit("ui_overview", who);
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
    this.taintShown(dueShown.map((x) => x.page), who);
    const recent = this.recentlyChanged(visible, dates, who, args.recent_all === true, why ?? "");
    const drafts = this.draftsOwned(visible, dates, who, args.drafts_all === true, first);
    return {
      as_of: formatDate(utcToday(this.now())),
      totals: { ...tally(pages), draft: pages.filter((x) => x.s.status === "draft").length, deprecated: pages.filter((x) => x.s.status === "deprecated").length },
      teams: [...new Set(pages.map((x) => x.s.owner_team))].sort().map((team) => ({ team, ...tally(pages.filter((x) => x.s.owner_team === team)) })),
      due_soon: dueShown.map((x) => x.s),
      stale: this.titled(staleShown, who),
      due_soon_total: dueSoon.length,
      stale_total: stale.length,
      ...recent,
      ...drafts,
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
      // How many sources it names, so the app asks for their state only where there are some.
      source_count: page.sources?.length ?? 0,
      sources_problem: Boolean(page.sourcesProblem),
      // Which version of the page this is: verify takes it back, and in local mode refuses another.
      // There it's the file and its attachments (an agent can add one to a draft without changing
      // the file); on GitHub, the file's blob, which verify doesn't use.
      ...(page.blob ? { version: this.localMode() ? pageVersion(this.root, page.path, page.blob) : page.blob } : {}),
    };
    // Local mode, with a change waiting on the page: the version agents are answered from, and the change.
    const copy = repo.verified?.get(page);
    return { ...shown, links: this.linksShown(page, page, who, repo, shown), ...(copy ? { verified: this.waitingChange(repo, page, copy, who) } : {}) };
  }

  /**
   * The change waiting on `page` (local mode): its verified version (`copy`, what agents are answered
   * from) before and the file after, each shown as ui_history shows a side, against the pages as
   * they are now, and tainting as one does. `version` is the copy's, which discard takes back with
   * the page's. A side gives its sources as a count, so `sources_changed` says whether a pin moved.
   * `citable` and `gate_reason` are agents' answer from the copy (past its review date, say).
   */
  private waitingChange(repo: Repo, page: Page, copy: Page, who: Identity) {
    const taint: { acl: string }[] = [];
    const side = (v: Page) => this.versionShown(repo, page, who, v, [repo], () => [repo], [], [], taint);
    const change = { before: side(copy), after: side(page) };
    this.taint(taint);
    const pins = (p: Page) => JSON.stringify([p.sourcesProblem ?? null, (p.sources ?? []).map((x) => [x.repo, x.path, x.commit])]);
    const gate = pageStatus(copy, repo, this.now());
    return {
      last_verified: copy.last_verified,
      version: copy.blob!,
      citable: gate.citable,
      ...(gate.citable ? {} : { gate_reason: gate.gate_reason }),
      change,
      sources_changed: pins(copy) !== pins(page),
    };
  }

  /**
   * The visible pages `shown` (what the caller is shown of `text`, a version of `page`: the
   * checkout's, or a PR head's) links to, by path, and the taint of all it names. ui_page's and
   * ui_pr_page's, so the two can't drift.
   */
  private linksShown(page: Page, text: Pick<Page, "path" | "body" | "title" | "description" | "acl">, who: Identity, repo: Repo, shown: { content: string; title: string; description: string | null }): Record<string, string> {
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
    const source = text as Page;
    this.taint(this.teamsNamed(source, who, text.body, shown.content));
    this.taint(this.teamsNamed(source, who, text.title, shown.title));
    if (typeof text.description === "string") this.taint(this.teamsNamed(source, who, text.description, shown.description!));
    return Object.fromEntries([...linked].map(([path, p]) => [path, p.id]));
  }

  /**
   * One of a page's attachments, for the web app to show: `src` must be a destination in the
   * page as the caller is shown it, naming a file of an allowed type under the knowledge root,
   * beside no page they can't see (its directory's pages, and the page whose `.assets/` it's
   * in). Read from the checkout, no symbolic link followed. Every refusal before the bytes is
   * one not_found, the same for a missing file and a hidden one; the id is resolved first, so a
   * hidden page reads as an unknown one.
   */
  async uiAttachment(args: { id: string; src: string; pr_number?: number }) {
    const who = await this.identity.get();
    this.permit("ui_attachment", who);
    const page = this.resolve(args.id, who);
    const repo = this.repo;
    const src = typeof args.src === "string" ? args.src : "";
    const notFound = () => new ToolError("not_found", `no attachment \`${src.slice(0, 300)}\` on \`${page.id}\``);
    if (args.pr_number !== undefined) return this.prAttachment(page, who, src, args.pr_number, notFound);
    // Nothing the page doesn't show the caller: a destination in its text as they're shown it.
    const { path, type, beside } = this.attachmentTarget(page, this.pageText(page, who), src, who, notFound);
    const bytes = readAttachment(this.root, repo.config.knowledge_root.replace(/\/+$/, ""), path);
    if (bytes === null) throw notFound();
    return this.attachmentAnswer(page, src, path, type, bytes === "too big" ? null : bytes, beside.pages);
  }

  /**
   * The file `src` names for `page`, by `text` (the page as the caller is shown it): a destination
   * the text holds, of an allowed type, in no dot-directory below the knowledge root (the loader
   * skips them; the root itself may be one, `.docs`), beside no page the caller can't see or that
   * didn't load. Any of that wrong is `notFound`, the same as no file.
   */
  private attachmentTarget(page: Page, text: string, src: string, who: Identity, notFound: () => ToolError) {
    if (!src || EXTERNAL.test(src) || !pageLinks(text).includes(src)) throw notFound();
    const path = resolveLink(page.path, linkPath(src));
    const root = this.repo.config.knowledge_root.replace(/\/+$/, "");
    const type = typeOfPath(path);
    // Under the root is checked where the file is read (readAttachment; at a PR head, the same here).
    if (!type || !path.startsWith(`${root}/`) || path.slice(root.length + 1).split("/").some((seg) => seg === "" || seg.startsWith("."))) throw notFound();
    const beside = besidePages(this.repo, path);
    if (beside.unreadable || beside.pages.some((p) => !canSee(p, who))) throw notFound();
    return { path, type, beside };
  }

  /** ui_attachment's answer, once the file is read: refused past the cap, or when it isn't what its name says. */
  private attachmentAnswer(page: Page, src: string, path: string, type: AttachmentType, bytes: Buffer | null, beside: readonly Page[]) {
    if (bytes === null || bytes.length > MAX_ATTACHMENT_BYTES) throw new ToolError("invalid", `\`${src}\` is over ${MAX_ATTACHMENT_BYTES / 1024 / 1024} MiB`);
    if (sniff(bytes) !== type) throw new ToolError("invalid", `\`${src}\` isn't the ${type.toUpperCase()} its name says`);
    // What it shows is the page's, and as restricted as the pages it sits beside.
    this.taint([page, ...beside]);
    return { id: page.id, path, mime: MIME[type], size: bytes.length, data: bytes.toString("base64") };
  }

  /**
   * ui_attachment for the caller's own open PR on `page` (`pr_number`), as the editor shows that
   * version: ownPr's checks first (any PR that isn't theirs is its one not_found), then the file
   * the head's page names, read from the head's tree: a file (no link, no submodule) at that path.
   */
  private async prAttachment(page: Page, who: Identity, src: string, n: number, notFound: () => ToolError) {
    const gh = this.identity.github;
    const repoSlug = this.current().config.github.repo;
    if (who.mode !== "github" || !gh || !repoSlug) throw new ToolError("unavailable", "`pr_number` needs github.repo in .knowledge/config.yaml and a GitHub token");
    if (!Number.isInteger(n) || n < 1 || n > 1e9) throw new ToolError("invalid", "`pr_number` must be a whole number from 1 to 1000000000");
    const pr = await this.ownPr(gh, repoSlug, await this.baseBranch(gh, repoSlug), n, page, who);
    const head = parsePage(page.path, pr.text) as Page; // ownPr parsed it as a page with the checkout's id, owner and acl
    const { path, type, beside } = this.attachmentTarget(page, this.pageText(head, who), src, who, notFound);
    const entries = await this.dirAt(new GitHubTree(gh, repoSlug), pr.head, posix.dirname(path), [posix.basename(path)], "open it on GitHub", "read");
    const e = Array.isArray(entries) ? entries.find((x) => x.path === posix.basename(path)) : undefined;
    if (!e || e.type !== "blob" || (e.mode !== "100644" && e.mode !== "100755")) throw notFound();
    let bytes: Buffer | null;
    try {
      bytes = await gh.getBlobBytes(repoSlug, e.sha, BLOB_JSON_CAP);
    } catch (err) {
      if (err instanceof BlobTooLargeError) bytes = null;
      else if (err instanceof GitHubError && err.status === 404) throw notFound();
      else throw new ToolError("unavailable", `GitHub didn't answer while reading \`${src}\` from PR #${n}; try again`);
    }
    return this.attachmentAnswer(page, src, path, type, bytes, beside.pages);
  }

  /**
   * A page as the caller's own open Docsworth PR has it, shown as ui_page shows the checkout's,
   * for the editor to change that version (`propose_edit` with `pr_number`). Under ownPr's checks,
   * the head's own page among them, before anything is shown or tainted.
   */
  async uiPrPage(args: { id: string; pr_number: number }) {
    const who = await this.identity.get();
    this.permit("ui_pr_page", who);
    const page = this.resolve(args.id, who);
    const gh = this.identity.github;
    const repoSlug = this.current().config.github.repo;
    if (who.mode !== "github" || !gh || !repoSlug) throw new ToolError("unavailable", "ui_pr_page needs github.repo in .knowledge/config.yaml and a GitHub token");
    const n = args.pr_number;
    if (!Number.isInteger(n) || n < 1 || n > 1e9) throw new ToolError("invalid", "`pr_number` must be a whole number from 1 to 1000000000");
    const repo = this.repo;
    const pr = await this.ownPr(gh, repoSlug, await this.baseBranch(gh, repoSlug), n, page, who);
    const head = parsePage(page.path, pr.text) as Page; // ownPr parsed it as a page with the checkout's id, owner and acl
    const description = typeof head.description === "string" ? this.pageText(head, who, head.description) : null;
    const shown = { content: this.pageText(head, who), title: this.pageText(head, who, head.title), description };
    this.taint([page]);
    return {
      id: page.id,
      path: page.path,
      type: head.type,
      status: head.status,
      review_every: head.review_every,
      ...shown,
      ...(shown.title !== head.title ? { title_redacted: true } : {}),
      ...(description !== (head.description ?? null) ? { description_redacted: true } : {}),
      links: this.linksShown(page, head, who, repo, shown),
      pr: { number: pr.number, url: pr.url },
    };
  }

  /**
   * The pages the web editor's `[[` suggests, from page `id` (the page being edited) or, without
   * one, for a new page. Only visible pages, and of those only the ones every reader of the edited
   * page can see as well: internal pages and `id`'s own audience (internal only for a new page,
   * whose audience can still change). A suggestion's title is written into the page as its link's
   * text, and showing a title taints this session, which would refuse the PR on a page of another
   * audience. For the same reason a page is left out whose title, as the caller sees it, names a
   * page outside those audiences. So this taints with nothing the edited page didn't already.
   */
  async uiLinkTargets(args: { id?: string } = {}) {
    const who = await this.identity.get();
    this.permit("ui_link_targets", who);
    const repo = this.current();
    const allowed = new Set([ACL_INTERNAL, args.id === undefined ? ACL_INTERNAL : this.resolve(args.id, who).acl]);
    // The teams a shown title names taint too, as reading that title would (all within `allowed`).
    const named: { acl: string }[] = [];
    const shown = visiblePages(repo, who)
      .filter((p) => allowed.has(p.acl))
      .map((page) => ({ page, title: this.titleOf(page, who) }))
      .filter(({ page, title }) => {
        const teams = this.teamsNamed(page, who, page.title, title);
        if (!teams.every((t) => allowed.has(t.acl))) return false;
        named.push(...teams);
        return true;
      });
    this.taint([...shown.map((s) => s.page), ...named]);
    return {
      root: repo.config.knowledge_root,
      pages: shown.map(({ page, title }) => ({ id: page.id, title, path: page.path })).sort((a, b) => a.title.localeCompare(b.title) || a.path.localeCompare(b.path)),
    };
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
  async uiGraph(args: { owner_team?: string; max_nodes?: number; around?: string } = {}) {
    const who = await this.identity.get();
    this.permit("ui_graph", who);
    const repo = this.current();
    const all = visiblePages(repo, who);
    // A page and its neighbours, for its page in the app: the visible pages it links to and that
    // link to it. Hidden and unknown ids give the same not_found.
    const centre = args.around === undefined ? null : this.resolve(args.around, who);
    const near = centre && new Set([centre, ...this.linksOf(centre, repo).filter((p) => canSee(p, who)), ...this.linkingTo(centre, all, repo)]);
    // One team's pages, for its page in the app: only those are named, so only those taint.
    const visible = all.filter((p) => (!args.owner_team || p.owner_team === args.owner_team) && (!near || near.has(p)));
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
    this.taintShown(shown, who);
    return {
      nodes: shown.map((p) => ({ ...this.summary(p, who), has_restricted_links: this.pageText(p, who).includes(RESTRICTED) })),
      edges: edges.map((e) => ({ from: e.from.id, to: e.to.id })),
      total: visible.length,
      teams: [...teams].sort(([a], [b]) => a.localeCompare(b)).map(([team, pages]) => ({ team, pages })),
    };
  }

  /** The visible pages `page` links to (the loader's links, as the graph reads them). */
  private linksOf(page: Page, repo: Repo): Page[] {
    const out = new Set<Page>();
    for (const link of page.links) {
      const target = repo.byPath.get(resolveLink(page.path, link));
      if (target && target !== page) out.add(target);
    }
    return [...out];
  }

  /** The pages among `visible` that link to `page`: the graph's edges into it. */
  private linkingTo(page: Page, visible: Page[], repo: Repo): Page[] {
    return visible.filter((p) => p !== page && p.links.some((l) => repo.byPath.get(resolveLink(p.path, l)) === page));
  }

  /**
   * Can a view show `p` without tainting a tab reading an `acl` page beyond what that page does?
   * It's internal or for `acl`'s audience, and its title, as `who` is shown it, names no other
   * team's page (`taintShown` would taint with that team).
   */
  private sameAudience(p: Page, acl: string, who: Identity): boolean {
    const a = acl.toLowerCase();
    return (p.acl === ACL_INTERNAL || p.acl.toLowerCase() === a) && this.titleTeams(p, who).every((t) => t.toLowerCase() === a);
  }

  /** A folder under the knowledge root, as `list` reads one: normalised, refused if it leaves the root. */
  private folder(path: string | undefined, repo: Repo): { rel: string; dir: string } {
    const rel = posix.normalize((path ?? "").replace(/^\/+|\/+$/g, "") || ".");
    if (rel === ".." || rel.startsWith("../")) throw new ToolError("invalid", "path must stay inside the knowledge root");
    const root = repo.config.knowledge_root;
    return { rel, dir: rel === "." ? root : `${root}/${rel}` };
  }

  /**
   * The overview's recently changed pages: by git's date of their last change, the internal ones
   * (`all`: every visible one), and how many of the newest RECENT_SHOWN the filter left out.
   * Internal pages taint nothing, so this list doesn't stop a tab from editing (the overview's
   * due-soon and stale lists still can, as they did).
   */
  private recentlyChanged(visible: Page[], dates: Map<string, string> | null, who: Identity, all: boolean, why: string) {
    if (!dates) return { recent: [], recent_others: 0, recent_why: why };
    const dated = visible
      .filter((p) => dates.has(p.path))
      .sort((a, b) => dates.get(b.path)!.localeCompare(dates.get(a.path)!) || a.path.localeCompare(b.path));
    const newest = dated.slice(0, RECENT_SHOWN);
    const quiet = (p: Page) => this.sameAudience(p, ACL_INTERNAL, who);
    const shown = (all ? dated : dated.filter(quiet)).slice(0, RECENT_SHOWN);
    this.taintShown(shown, who);
    return {
      recent: shown.map((p) => ({ ...this.summary(p, who), changed: dates.get(p.path)! })),
      recent_others: all ? 0 : newest.filter((p) => !quiet(p)).length,
    };
  }

  /**
   * The drafts waiting on the caller's verify: visible drafts whose team the caller is on (verify's
   * rule), newest change first, by title outside git. Like recently changed, only those whose
   * audience is everyone's unless `all`, counting the rest, so the landing page taints nothing;
   * `first` is the overview's list_limit. A merged draft had nowhere to be found (round 6's owner).
   */
  private draftsOwned(visible: Page[], dates: Map<string, string> | null, who: Identity, all: boolean, first: <T>(xs: T[]) => T[]) {
    const changed = (p: Page) => dates?.get(p.path);
    const mine = visible
      .filter((p) => p.status === "draft" && who.teams.has(p.owner_team.toLowerCase()))
      .sort((a, b) => (changed(b) ?? "").localeCompare(changed(a) ?? "") || this.titleOf(a, who).localeCompare(this.titleOf(b, who)) || a.path.localeCompare(b.path));
    const listed = all ? mine : mine.filter((p) => this.sameAudience(p, ACL_INTERNAL, who));
    const shown = first(listed);
    this.taintShown(shown, who);
    return {
      drafts: shown.map((p) => {
        const date = changed(p);
        return { ...this.summary(p, who), ...(date ? { changed: date } : {}) };
      }),
      drafts_total: listed.length,
      drafts_others: mine.length - listed.length,
    };
  }

  /**
   * One folder of the visible tree, for the app's sidebar: as `list` gives it, with each page's
   * summary. `with_acl` keeps only internal pages and that audience's, counting the rest in
   * `others`: a tab reading an `acl` page is tainted by nothing new, so it can still edit it.
   * `current`, the page being read, is kept whatever the filter.
   */
  async uiTree(args: { path?: string; with_acl?: string; current?: string } = {}) {
    const who = await this.identity.get();
    this.permit("ui_tree", who);
    const repo = this.current();
    // The page being read stays in its folder whatever the filter: reading it tainted the tab
    // with its audience and its title's teams already. Hidden or unknown, the same not_found.
    const pinned = args.current === undefined ? null : this.resolve(args.current, who);
    const visible = visiblePages(repo, who);
    const { rel, dir } = this.folder(args.path, repo);
    const inDir = visible.filter((p) => posix.dirname(p.path) === dir);
    // Each subfolder holding a visible page, as `list` (a team-only folder isn't revealed to
    // others), with the pages below it.
    const below = new Map<string, Page[]>();
    for (const p of visible)
      if (p.path.startsWith(`${dir}/`) && posix.dirname(p.path) !== dir) {
        const d = p.path.slice(dir.length + 1).split("/")[0]!;
        below.set(d, [...(below.get(d) ?? []), p]);
      }
    if (inDir.length === 0 && below.size === 0) throw new ToolError("not_found", `no directory \`${rel}\``);
    const quiet = (p: Page) => args.with_acl === undefined || p === pinned || this.sameAudience(p, args.with_acl, who);
    const kept = inDir.filter(quiet);
    // A folder's name comes from the pages in it. Filtered, only folders holding a page the filter
    // keeps are listed (the rest counted).
    const dirs = [...below].filter(([, ps]) => ps.some(quiet)).map(([d]) => d).sort();
    // A folder listed for a team's pages alone taints with them, whoever asked: the server can't
    // know the tab already read that audience (filtered, it adds nothing to one that did).
    for (const d of dirs) {
      const ps = below.get(d)!;
      if (!ps.some((p) => this.sameAudience(p, ACL_INTERNAL, who))) this.taint(ps.filter(quiet));
    }
    const index = kept.find((p) => posix.basename(p.path) === "index.md");
    this.taintShown(kept, who);
    return {
      path: rel,
      index: index ? this.summary(index, who) : null,
      pages: kept.filter((p) => p !== index).map((p) => this.summary(p, who)).sort((a, b) => a.title.localeCompare(b.title)),
      dirs: dirs.map((d) => (rel === "." ? d : `${rel}/${d}`)),
      others: inDir.length - kept.length + (below.size - dirs.length),
    };
  }

  /**
   * The visible pages, for the app's index: filtered, sorted, and each with the date git last
   * changed it. Only the pages returned are named, so only those taint; `teams` counts every
   * team's visible pages and names none.
   */
  async uiPages(args: { type?: PageType; owner_team?: string; status?: string; path?: string; sort?: string; limit?: number } = {}) {
    const who = await this.identity.get();
    this.permit("ui_pages", who);
    if (args.type !== undefined && !PAGE_TYPES.includes(args.type)) throw new ToolError("invalid", `unknown type \`${args.type}\``);
    if (args.status !== undefined && !UI_STATUSES.includes(args.status)) throw new ToolError("invalid", `unknown status \`${args.status}\``);
    if (args.sort !== undefined && !UI_SORTS.includes(args.sort)) throw new ToolError("invalid", `unknown sort \`${args.sort}\``);
    const { dates, why } = await datesOr(await this.history(), this.root, this.current().config.knowledge_root);
    // The look at the repo after the last await.
    const repo = this.current();
    this.permit("ui_pages", who);
    const visible = visiblePages(repo, who);
    const where = args.path === undefined ? null : this.folder(args.path, repo);
    const status = (p: Page) => {
      const s = pageStatus(p, repo, this.now());
      if (args.status === "overdue" || args.status === "due_soon") return p.status !== "deprecated" && s.sla.state === args.status;
      return !args.status || p.status === args.status;
    };
    const chosen = visible.filter(
      (p) => (!args.type || p.type === args.type) && (!args.owner_team || p.owner_team === args.owner_team) && (!where || where.rel === "." || p.path.startsWith(`${where.dir}/`)) && status(p),
    );
    const rows = chosen.map((p) => ({ page: p, s: { ...this.summary(p, who), changed: dates?.get(p.path) ?? null } }));
    const last = (a: string | null, b: string | null, dir: 1 | -1) => (a === b ? 0 : a === null ? 1 : b === null ? -1 : dir * a.localeCompare(b));
    // By the title shown: a sort by the written one could place a page by a hidden page's name.
    const byTitle = (a: (typeof rows)[number], b: (typeof rows)[number]) => a.s.title.localeCompare(b.s.title) || a.s.path.localeCompare(b.s.path);
    rows.sort((a, b) => (args.sort === "changed" ? last(a.s.changed, b.s.changed, -1) : args.sort === "due" ? last(a.s.due, b.s.due, 1) : 0) || byTitle(a, b));
    const shown = args.limit === undefined ? rows : rows.slice(0, args.limit);
    this.taintShown(shown.map((r) => r.page), who);
    const teams = new Map<string, number>();
    for (const p of visible) teams.set(p.owner_team, (teams.get(p.owner_team) ?? 0) + 1);
    return {
      pages: shown.map((r) => r.s),
      total: rows.length,
      teams: [...teams].sort(([a], [b]) => a.localeCompare(b)).map(([team, pages]) => ({ team, pages })),
      ...(dates ? {} : { changed_why: why }),
    };
  }

  /**
   * The visible pages that link to page `id`: the graph's edges into it. Without `all`, only
   * internal ones and those of the page's own audience, which taint nothing a reader of the page
   * isn't already tainted by; `others` counts the rest.
   */
  async uiBacklinks(args: { id: string; all?: boolean }) {
    const who = await this.identity.get();
    this.permit("ui_backlinks", who);
    const page = this.resolve(args.id, who);
    const repo = this.repo;
    const from = this.linkingTo(page, visiblePages(repo, who), repo);
    const kept = args.all ? from : from.filter((p) => this.sameAudience(p, page.acl, who));
    this.taintShown(kept, who);
    return {
      pages: kept.map((p) => this.summary(p, who)).sort((a, b) => a.title.localeCompare(b.title)),
      others: from.length - kept.length,
    };
  }

  /**
   * `run` on page `id`, answered from one look at the repo: after its awaits `tool`'s policy is
   * checked again and the id resolved again, and a page that changed meanwhile (a reload makes
   * every page anew) is run once more. Hidden by then, it's the same not_found an unknown id gets.
   */
  private async stable<T>(tool: string, id: string, who: Identity, run: (page: Page) => Promise<T>): Promise<{ page: Page; out: T }> {
    for (let attempt = 0; attempt < 2; attempt++) {
      const page = this.resolve(id, who);
      const out = await run(page);
      // The policy in force now, as `readWith` decides after its await: one that changed while
      // git or GitHub was read refuses the call.
      this.permit(tool, who);
      if (this.resolve(id, who) === page) return { page, out };
    }
    throw new ToolError("unavailable", "the page changed while it was being read; try again");
  }

  /**
   * The page's file as the checkout holds it, for git to date its lines by (`goneFiles` matches
   * them to the text shown); null where it can't be read.
   */
  private fileOf(page: Page): string | null {
    try {
      return readFileSync(join(this.root, page.path), "utf8");
    } catch {
      return null;
    }
  }

  /** `text` of the page at `path` as `who` may see it, redacted against `repo` (today's, or an overlay of it). */
  private textIn(repo: Repo, path: string, who: Identity, text: string): string {
    const shown = redactLinks(text, path, repo, who);
    return this.mirror.length ? redactHiddenLinks(shown, this.mirror.filter((m) => !canSee(m, who)), RESTRICTED) : shown;
  }

  /**
   * Page `id`'s history: the commits that changed its file, newest first, each a date, an author
   * and a sha, never a subject (a subject can name a page the reader can't see). The list stops
   * where an older version is another page, one the reader can't see, or the page for another
   * audience than today's. With `commit` (one of
   * the newest HISTORY_WINDOW listed), that change's two sides instead.
   */
  async uiHistory(args: { id: string; commit?: string; limit?: number }) {
    const who = await this.identity.get();
    this.permit("ui_history", who);
    const asked = this.resolve(args.id, who);
    const missing = () => new ToolError("not_found", `no change \`${String(args.commit)}\` to \`${asked.id}\``);
    if (args.commit !== undefined && (typeof args.commit !== "string" || !SHA.test(args.commit))) throw missing();
    const limit = args.limit ?? HISTORY_WINDOW;
    const git = await this.history();
    const { page, out } = await this.stable("ui_history", args.id, who, async (page) => {
      // Before anything reads an object: a clone git can't read without fetching isn't read.
      if (!(await checkoutOf(git, this.root))) return { why: await noHistory(git, this.root) };
      const log = await fileLog(git, this.root, page.path, HISTORY_WINDOW);
      if (!log) return { why: await noHistory(git, this.root) };
      // The versions are read a few at a time, and only as far as the answer needs: one more than
      // the list shows, or the asked commit. The list stops at the first that isn't this page.
      const window: FileCommit[] = [];
      let cut = false;
      for (let at = 0; at < log.length && !cut; at += HISTORY_BATCH) {
        const batch = log.slice(at, at + HISTORY_BATCH);
        const versions = await readBlobs(git, this.root, batch.map((c) => c.after ?? c.before ?? ""), MAX_PAGE_BYTES);
        for (const c of batch) {
          const v = versionOf(page.path, versions.get(c.after ?? c.before ?? ""));
          // Another page, one the reader can't see, or the page for another audience than today's:
          // listing that version's commits would draw what its audience saw, untainted.
          if (!v || !isPage(v) || v.id !== page.id || !canSee(v, who) || v.acl.toLowerCase() !== page.acl.toLowerCase()) {
            cut = true;
            break;
          }
          window.push(c);
        }
        if (args.commit === undefined ? window.length > limit : window.some((x) => x.sha === args.commit)) break;
      }
      if (args.commit === undefined) return { window, full: !cut && window.length === HISTORY_WINDOW };
      const c = window.find((x) => x.sha === args.commit);
      // Said once `stable` has checked the policy and the page again, not from here.
      if (!c) return { missing: true as const };
      return { window, full: false, sides: await this.historySides(git, page, who, c) };
    });
    if ("why" in out) {
      const why = String(out.why);
      // A change asked for where history can't be read is refused, not answered in the list's shape.
      if (args.commit !== undefined) throw new ToolError("unavailable", why);
      return { checked: false, commits: [], more: false, why };
    }
    if ("missing" in out) throw missing();
    this.taint([page]);
    if ("sides" in out && out.sides) {
      this.taint(out.sides.taint);
      return { checked: true, before: out.sides.before, after: out.sides.after };
    }
    // The hidden store keeps no attachment over the limit: say which of this page's it doesn't, from
    // the page's own `.assets/` as it is now (never a snapshot's list, which may name another's).
    const dir = assetsDir(page.path);
    const leftOut = git.store ? oversizedIn(this.root, dir).filter((rel) => ownsAttachment(page.path, `${dir}/${rel}`)) : [];
    return {
      checked: true,
      commits: out.window.slice(0, limit).map((c) => ({ sha: c.sha, date: c.date, author: c.author })),
      more: out.window.length > limit || out.full,
      ...(leftOut.length ? { left_out: leftOut } : {}),
      ...(git.note ? { note: git.note } : {}),
    };
  }

  /**
   * The two sides of change `c` to `page`: its file before (at the first parent) and after. Each
   * is redacted against the pages as they were at its commit as well as today (`overlayAt`), and
   * says what it shows to taint with. Withheld, one value whatever the reason, where it isn't
   * this page, `who` couldn't see it, it's too large, or too much has changed since.
   */
  private async historySides(git: GitRunner, page: Page, who: Identity, c: FileCommit) {
    const kr = this.repo.config.knowledge_root;
    const at = await checkoutOf(git, this.root);
    // Today as git has it: one named commit, and the working tree against that same commit.
    const head = at && (await listTree(git, this.root, at.head, kr));
    const dirty = at && (await changedPaths(git, this.root, at.head, kr));
    const blobs = await readBlobs(git, this.root, [c.before ?? "", c.after ?? ""], MAX_PAGE_BYTES);
    const taint: { acl: string }[] = [];
    const side = async (blob: string | null, commit: string) => {
      if (!blob) return ABSENT;
      const v = versionOf(page.path, blobs.get(blob));
      if (!v || !isPage(v) || v.id !== page.id || !canSee(v, who) || !head || !dirty) return WITHHELD;
      // How links were read then: the config's docs site, knowledge root and repository. One that
      // can't be read can't say, and one with another knowledge root listed pages this listing
      // doesn't: either way the side isn't shown.
      const cfg = await listTree(git, this.root, commit, CONFIG_PATH);
      const cfgText = cfg?.get(CONFIG_PATH) ? (await readBlobs(git, this.root, [cfg.get(CONFIG_PATH)!], 1 << 20)).get(cfg.get(CONFIG_PATH)!) : undefined;
      let config: Config;
      try {
        if (cfgText === undefined) return WITHHELD;
        config = parseConfig(cfgText);
      } catch {
        return WITHHELD;
      }
      if (config.knowledge_root.replace(/\/+$/, "") !== kr.replace(/\/+$/, "")) return WITHHELD;
      const then = await listTree(git, this.root, commit, kr);
      if (!then) return WITHHELD;
      // The page paths that differ between that commit and today: by blob, in one listing only,
      // or changed in the working tree. Each is read as it was then.
      const differ = new Set([...dirty, ...[...then].filter(([p, id]) => head.get(p) !== id).map(([p]) => p), ...[...head.keys()].filter((p) => !then.has(p))]);
      const pages = [...differ].filter((p) => p.endsWith(".md") && then.has(p));
      // What the overlay reads: the pages as they were then, not every file that changed.
      if (pages.length > HISTORY_OVERLAY_MAX) return WITHHELD;
      const texts = await readBlobs(git, this.root, pages.map((p) => then.get(p)!), MAX_PAGE_BYTES);
      // A version that can't be read (too large, or missing) can't say what it was: its id and
      // the routes a docs site gave it unknown, its links can't all be redacted. Fail closed.
      if (pages.some((p) => !texts.has(then.get(p)!))) return WITHHELD;
      return { v, then: new Map(pages.map((p) => [p, versionOf(p, texts.get(then.get(p)!))] as const)), config };
    };
    const before = await side(c.before, `${c.sha}^`);
    const after = await side(c.after, c.sha);
    // Built from the repo as it is after the awaits; `stable` checks the page didn't change since.
    const repo = this.current();
    /**
     * The overlays a side's text is redacted against, in turn: as today's config reads links, and,
     * where the config read them otherwise then (another docs site, knowledge root or repository),
     * as it did. Each pass only takes away, so a link either reading hides stays hidden.
     */
    const overlays = (overlay: Repo, config: Config): Repo[] => {
      const routing = (c: Config) => JSON.stringify([c.site_url ?? null, c.knowledge_root, c.github.repo ?? null, c.github.api_url ?? null]);
      return routing(config) === routing(repo.config) ? [overlay] : [overlay, { ...overlay, config: { ...repo.config, site_url: config.site_url, knowledge_root: config.knowledge_root, github: { ...repo.config.github, repo: config.github.repo, api_url: config.github.api_url } } }];
    };
    const shown = (s: typeof before) => {
      if (!("v" in s)) return s;
      const { v, then, config } = s;
      const { repo: overlay, kept } = overlayAt(repo, who, then);
      const passesFor = (w: Identity) => overlays(overlayAt(repo, w, then).repo, config);
      const thenPages = [...then.values()].filter((x): x is Page => Boolean(x && isPage(x)));
      return this.versionShown(repo, page, who, v, overlays(overlay, config), passesFor, kept, thenPages, taint);
    };
    return { before: shown(before), after: shown(after), taint };
  }

  /**
   * Version `v` of `page` as `who` is shown it: its title, body and fields, each redacted through
   * `passes` in turn (each only takes away, so a link either reading hides stays hidden), with what
   * it shows pushed to `taint`. ui_history's sides, read against overlays of the pages as they were;
   * ui_page's waiting change, against the pages as they are. `passesFor` gives another identity's
   * passes, `kept` the linked pages shown as they were then, `thenPages` every version read then.
   */
  private versionShown(
    repo: Repo,
    page: Page,
    who: Identity,
    v: Page,
    passes: Repo[],
    passesFor: (who: Identity) => Repo[],
    kept: readonly Page[],
    thenPages: readonly Page[],
    taint: { acl: string }[],
  ) {
    const through = (rs: Repo[], who: Identity, t: string) => rs.reduce((acc, r) => this.textIn(r, page.path, who, acc), t);
    const text = (t: string) => through(passes, who, t);
    const title = text(v.title);
    const body = text(v.body);
    const description = typeof v.description === "string" ? text(v.description) : null;
    // What it shows taints the tab: its own audience, the pages it links to (today's and, where
    // kept, as they were then), the pages its supersedes names, and teams its text names.
    taint.push({ acl: v.acl });
    const keptAt = new Map(kept.map((k) => [k.path, k]));
    for (const link of new Set([...extractLinks(body), ...pageLinks(body).filter((d) => d && !EXTERNAL.test(d)).map(linkPath)])) {
      const target = resolveLink(page.path, link);
      const now = repo.byPath.get(target);
      if (now && canSee(now, who)) taint.push({ acl: now.acl });
      const thenPage = keptAt.get(target);
      if (thenPage) {
        // Kept as it was then: its audience then, and the page with its id now.
        taint.push({ acl: thenPage.acl });
        const sameId = repo.byId.get(thenPage.id);
        if (sameId && canSee(sameId, who)) taint.push({ acl: sameId.acl });
      }
    }
    const supersedes = (v.supersedes ?? []).filter((id) => {
      const p = repo.byId.get(id);
      return Boolean(p && canSee(p, who));
    });
    for (const id of supersedes) taint.push({ acl: repo.byId.get(id)!.acl });
    // Only a team some page is restricted to, now or then, can change what the text names.
    // (Mirrored pages too: the text is redacted against them, so a team only they're for counts.)
    const audiences = new Set([...repo.pages, ...this.mirror, ...thenPages].map((p) => p.acl.toLowerCase()));
    for (const team of [...who.teams].filter((t) => audiences.has(t.toLowerCase()))) {
      const without: Identity = { ...who, teams: new Set([...who.teams].filter((t) => t !== team)) };
      const theirPasses = passesFor(without);
      const theirText = (t: string) => through(theirPasses, without, t);
      if (theirText(v.title) !== title || theirText(v.body) !== body || (description !== null && theirText(v.description!) !== description)) taint.push({ acl: team });
    }
    return {
      title,
      body,
      fields: {
        type: v.type,
        status: v.status,
        owner_team: v.owner_team,
        acl: v.acl,
        review_every: v.review_every,
        last_verified: v.last_verified,
        applies_to: v.applies_to ?? [],
        description,
        supersedes,
        sources: v.sources?.length ?? 0,
      },
    };
  }

  /**
   * The files page `id` names that are gone, by `freshness`'s rule, from the page as `who` is
   * shown it: never from the raw file, so a hidden link's text names nothing here.
   */
  async uiGone(args: { id: string }) {
    const who = await this.identity.get();
    this.permit("ui_gone", who);
    const git = await this.history();
    const { page, out } = await this.stable("ui_gone", args.id, who, (page) => goneFiles(git, this.root, page.path, this.fileOf(page), this.pageText(page, who)));
    // A file's name can come from text only a team sees (a link's label to its page): taint as
    // ui_page does, with the teams whose pages the text names.
    this.taint([page]);
    this.taint(this.teamsNamed(page, who, page.body, this.pageText(page, who)));
    return out;
  }

  /**
   * Page `id`'s sources and whether each file changed since its pin, read with the caller's own
   * token. A source's repository and path are shown only once its repository is confirmed as
   * another one than the knowledge repo, by id (as verify shows them). Reads are kept per caller.
   */
  async uiSources(args: { id: string }) {
    const who = await this.identity.get();
    this.permit("ui_sources", who);
    const first = this.resolve(args.id, who);
    const count = first.sources?.length ?? 0;
    const problem = Boolean(first.sourcesProblem);
    if (!count && !problem) return { checked: true, sources: [], problem: false };
    const gh = this.identity.github;
    const repoSlug = this.current().config.github.repo;
    if (who.mode !== "github" || !gh || !repoSlug || !who.login) {
      this.taint([first]);
      return { checked: false, count, problem, why: "reading sources needs GitHub mode, github.repo in .knowledge/config.yaml, and a token" };
    }
    // A malformed field names nothing that can be checked; its message isn't repeated here.
    if (problem) {
      this.taint([first]);
      return { checked: true, sources: [], problem: true };
    }
    const cache = sourceCacheFor(`${repoSlug.toLowerCase()}\0${who.login.toLowerCase()}`);
    const { page, out } = await this.stable("ui_sources", args.id, who, (page) => checkSources([page], gh, { knowledgeRepo: repoSlug, budget: UI_SOURCE_BUDGET, cache, ...this.readGate() }));
    this.taint([page]);
    return {
      checked: true,
      problem: false,
      sources: (out[0]?.sources ?? []).map((s) => {
        const o = s.outcome;
        if (!s.confirmed) return { state: "unchecked" as const, reason: o.state === "unchecked" ? o.reason : SOURCE_REASONS.unconfirmed };
        const named = { repo: s.repo, path: s.path, commit: s.commit.slice(0, 7) };
        if (o.state === "changed") return { ...named, state: o.state, change: o.change, compare_url: o.compare_url, file_url: o.file_url };
        if (o.state === "unchecked") return { ...named, state: o.state, reason: o.reason };
        return { ...named, state: o.state };
      }),
    };
  }

  /**
   * People's search, for the web app: the agents' ranking plus the last word completed as it's
   * typed, one typo forgiven and "quoted phrases" (SearchIndex.match), never offered to agents.
   * Over `visiblePages` and the filters, through the citation gate as `search` is: `results` are
   * the rows from `offset` (citable pages, or every match with `include_stale`), `total` how many
   * rows there are, `excluded` the first five gated pages, on the first page only. Each result
   * carries the ranges of its title and snippet to mark, and, when its best section sits under an
   * h2–h6, `heading`: the text of every heading from the page's start through that one, which the
   * app turns into that heading's id as the page view does. No score: IDF counts every page.
   * Taints with every page it returns, as `search` does; nothing goes in the agents' usage log.
   */
  async uiSearch(args: { query: string; type?: PageType; owner_team?: string; include_stale?: boolean; limit?: number; offset?: number }) {
    if (!args.query?.trim()) throw new ToolError("invalid", "query is empty");
    const who = await this.identity.get();
    this.permit("ui_search", who);
    const repo = this.current();
    const index = this.index;
    const denied = repo.config.policy.include_stale === "denied";
    const includeStale = Boolean(args.include_stale) && !denied;
    const limit = Math.min(Math.max(args.limit ?? 25, 1), 100);
    const offset = Math.max(args.offset ?? 0, 0);
    const now = this.now();
    const visible = new Set(visiblePages(repo, who));
    const accept = (i: number) => {
      const p = repo.pages[i]!;
      return visible.has(p) && (!args.type || p.type === args.type) && (!args.owner_team || p.owner_team === args.owner_team);
    };
    const query = parseQuery(args.query);
    if (query.phrases.length && !index.hasPositions) throw new ToolError("unavailable", "phrase search needs docsworth serve");
    const found = index.match(query, accept);

    const rows: Page[] = [];
    const gated: { page: Page; reason: string }[] = [];
    for (const hit of found.hits) {
      const page = repo.pages[hit.index]!;
      const status = pageStatus(page, repo, now);
      if (status.citable || includeStale) rows.push(page);
      else if (gated.length < 5) gated.push({ page, reason: status.gate_reason! });
    }
    const shown = rows.slice(offset, offset + limit);
    const excluded = offset === 0 ? gated : [];
    const results = shown.map((page) => {
      const status = pageStatus(page, repo, now);
      const title = this.titleOf(page, who);
      const { snippet, heading, section } = this.whereMatched(page, who, title, found);
      return {
        ...this.summary(page, who),
        snippet,
        marks: { title: marksIn(title, found), snippet: marksIn(snippet, found) },
        ...(heading ? { heading, section } : {}),
        ...(status.citable ? {} : { gate: status.gate_reason }),
      };
    });
    this.taint([...shown, ...excluded.map((x) => x.page)]);
    return {
      results,
      excluded: excluded.map(({ page, reason }) => {
        const title = this.titleOf(page, who);
        return { id: page.id, title, owner_team: page.owner_team, reason, marks: { title: marksIn(title, found) } };
      }),
      total: rows.length,
      ...(offset + limit < rows.length ? { next_offset: offset + limit } : {}),
      ...(denied ? { stale_denied: true } : {}),
    };
  }

  /**
   * Where a people's query matched in `page` as `who` is shown it: the section (a heading and what
   * follows it, up to the next) holding the most marked words, and a snippet cut from it; the
   * whole page's text when no section holds one. The page is read as the page view reads it: the
   * title line split off by `titleLine` and parsed apart (its heading still counts toward the ids
   * after it). `heading` is the text of every heading through the section's, for an h2–h6 among
   * the first MAX_LINKED_HEADINGS, and `section` the headings it sits under, from its h2 down.
   */
  private whereMatched(page: Page, who: Identity, title: string, found: { terms: ReadonlySet<string>; phrases: readonly string[][] }): { snippet: string; heading?: string[]; section?: string[] } {
    const { headings, levels, sections } = pageSections(this.pageText(page, who), title);
    let best: (typeof sections)[number] | null = null;
    let most = 0;
    for (const s of sections) {
      const marked = marksIn(s.text, found).length;
      if (marked > most) [best, most] = [s, marked];
    }
    const terms = new Set([...found.terms, ...found.phrases.flat()]);
    const snippet = snippetAround(best ? best.text : sections.map((s) => s.text).join(" "), terms);
    if (best === null || best.heading < 0 || best.level < 2 || best.heading >= MAX_LINKED_HEADINGS) return { snippet };
    // The headings it sits under, h2 down, for the app to name it by: `Rollback > Steps`.
    const section = [best.heading];
    for (let i = best.heading - 1; i >= 0 && levels[section[0]!]! > 2; i--) if (levels[i]! < levels[section[0]!]! && levels[i]! >= 2) section.unshift(i);
    return { snippet, heading: headings.slice(0, best.heading + 1), section: section.map((i) => headings[i]!) };
  }

  /** What every write needs first: the policy, a live identity, a GitHub repo. */
  private async writeIdentity(tool: string) {
    // A global switch needs no identity: refuse before GitHub is asked anything.
    if (this.current().config.policy.writes === "disabled") this.permit(tool, LOCAL_IDENTITY_FOR_POLICY);
    const who = await this.identity.fresh();
    this.permit(tool, who);
    const repoSlug = this.current().config.github.repo;
    // Local mode: the folder itself, by the local person, once the provider knows them (fromEnv).
    if (!repoSlug) {
      if (who.mode !== "local" || !who.canWrite) throw new ToolError("unavailable", "writes need github.repo in .knowledge/config.yaml and a GitHub token");
      return { who, gh: null, repoSlug: null };
    }
    const gh = this.identity.github;
    if (who.mode !== "github" || !gh) throw new ToolError("unavailable", "writes need github.repo in .knowledge/config.yaml and a GitHub token");
    return { who, gh, repoSlug };
  }

  /** Where a write lands: a pull request, after the push check, or the folder (local mode). */
  private async landerFor(who: Identity, gh: GitHubClient | null, repoSlug: string | null): Promise<Lander> {
    if (!gh || !repoSlug) return new FolderLander(this.root, this.current().config, who.login ?? "the local person", undefined, this.folderWritten ?? undefined);
    return new GitHubLander(gh, repoSlug, await this.pushContext(who, gh, repoSlug), this.openedFor(who));
  }

  /** Team mode: the person a write is for, credited in each commit and noted with each PR it opens. */
  private openedFor(who: Identity) {
    const team = this.team;
    if (!team || !who.login) return null;
    const login = who.login;
    return { credit: coAuthor(team.userId, login), record: (n: number, branch: string) => team.record(n, branch, login) };
  }

  /** Team mode: the sources check asks GitHub whether the person, not the server, can read each repository. */
  private readGate(): Pick<SourceOptions, "canRead"> {
    const team = this.team;
    return team ? { canRead: (repo) => team.canRead(repo) } : {};
  }

  /** A write's file landed: the folder's changes are read from the next call on. */
  private async land(lander: Lander, req: FileRequest): Promise<Landed> {
    try {
      return await landFile(lander, req);
    } finally {
      if (lander.kind === "folder") this.invalidate();
    }
  }

  private async landMany(lander: Lander, req: LandChangeRequest): Promise<Landed> {
    try {
      return await landChange(lander, req);
    } finally {
      if (lander.kind === "folder") this.invalidate();
    }
  }

  /** The draft rule's text (local mode), or its refusal: making a page canonical is verify's. */
  private drafted(before: string, after: string, changed?: boolean): string {
    const r = draftRule(before, after, changed);
    if ("refused" in r) throw new ToolError(r.refused === CANONICAL_BY_VERIFY ? "forbidden" : "invalid", r.refused);
    return r.text;
  }

  /**
   * On GitHub, as in a folder, only verify makes a page canonical: its owner check is live, and its
   * PR names who vouched. propose_edit had opened a PR making a draft canonical for anyone with push.
   * `before` is the default branch's page.
   */
  private refuseNewCanonical(before: string, after: string, page: Pick<Page, "id" | "owner_team">): void {
    if (statusOf(before) !== "canonical" && statusOf(after) === "canonical")
      throw new ToolError(
        "forbidden",
        `only \`verify\`, by a member of @${this.repo.config.github.org}/${page.owner_team}, makes \`${page.id}\` canonical: propose_edit can't set \`status: canonical\` on a page that isn't`,
      );
  }

  private async pushContext(who: Identity, gh: GitHubClient, repoSlug: string) {
    if (!who.canWrite) throw new ToolError("forbidden", this.team ? `@${who.login} has no push access to ${repoSlug}` : `your token has no push access to ${repoSlug}`);
    // Team mode: the server's account makes every write, so it needs push too.
    if (this.team && !this.team.serverCanWrite) throw new ToolError("unavailable", `the server's account has no push access to ${repoSlug}`);
    return this.baseBranch(gh, repoSlug);
  }

  /** The default branch, resolved once. Needs no push access: check_pr reads it too. */
  private async baseBranch(gh: GitHubClient, repoSlug: string): Promise<string> {
    this.defaultBranch ??= this.repo.config.github.default_branch ?? (await gh.getRepo(repoSlug)).default_branch;
    return this.defaultBranch;
  }

  /** Common preamble for writes to a page: live identity, visibility, and where the write lands. */
  private async writeContext(tool: string, id: string): Promise<WriteContext> {
    const { who, gh, repoSlug } = await this.writeIdentity(tool);
    const page = this.resolve(id, who);
    return { who, page, lander: await this.landerFor(who, gh, repoSlug) };
  }

  /** The same for a write that creates a page: no id to resolve. */
  private async newWriteContext(tool: string): Promise<Omit<WriteContext, "page">> {
    const { who, gh, repoSlug } = await this.writeIdentity(tool);
    return { who, lander: await this.landerFor(who, gh, repoSlug) };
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
    /** A new path for the page, under the knowledge root: one PR moves its file and attachments, and rewrites the links to them. */
    move_to?: string;
    /** Files committed in the page's `.assets/`, each linked from the page as it will be. */
    attachments?: { name: string; data: string }[];
    /** Add the change to this open Docsworth PR of the caller's, instead of opening one. */
    pr_number?: number;
  }) {
    if (!args.reason?.trim()) throw new ToolError("invalid", "a reason is required");
    const modes = (args.edits ? 1 : 0) + (args.body !== undefined ? 1 : 0) + (args.content !== undefined ? 1 : 0) + (args.append !== undefined ? 1 : 0);
    if (modes > 1) throw new ToolError("invalid", "give exactly one of `edits`, `body`, `content` or `append`");
    if (modes === 0 && args.frontmatter === undefined && args.move_to === undefined && args.attachments === undefined)
      throw new ToolError("invalid", "give exactly one of `edits`, `body`, `content` or `append`, or `frontmatter`");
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
    if (args.move_to !== undefined) {
      if (args.polish) throw new ToolError("invalid", "a polish keeps every link as written, so it can't go with `move_to`");
      if (args.pr_number !== undefined) throw new ToolError("invalid", "`move_to` can't go with `pr_number`: a PR that moves a page can't be updated here; open a new one");
      const shape = checkDestination(this.current().config.knowledge_root, args.move_to, "");
      if ("refused" in shape) throw new ToolError("invalid", shape.refused);
    }
    const uploads = this.checkUploads(args);
    if (args.pr_number !== undefined && args.draft !== undefined) throw new ToolError("invalid", "`draft` can't change an open PR; leave it out with `pr_number`");
    const ctx = await this.writeContext("propose_edit", args.id);
    const { who, page, lander } = ctx;

    // Taint check: once this session has seen a team-only page, refuse to write into a
    // page with a different (broader) audience, which could carry that content out.
    this.refuseLeak("propose_edit", page.acl, "target pages with the same audience");
    if (args.move_to !== undefined || args.attachments !== undefined || args.pr_number !== undefined) return this.proposeChange(args, ctx, fields, uploads);

    let checked: string | undefined;
    // The `frontmatter` fields the PR changes from the default branch's, by whichever argument:
    // one already holding its value isn't one.
    let changedFields: string[] = [];
    const retiring = () => changedFields.includes("status") && fields?.status === "deprecated";
    // The page as written, for the answer's status (local mode).
    let written = "";
    // Local mode: the draft rule made a canonical page a draft, so its verified copy is kept.
    let keep = false;
    const landed = await this.land(lander, {
      verb: "propose",
      pageId: page.id,
      path: page.path,
      transform: (current) => {
        // The page on the default branch must be the one resolved here, before anything is applied
        // to it: an audience narrowed there since the load isn't written into from this view, and
        // whether an edit matched says nothing of what it holds.
        if (!samePage(current, page)) throw stalePage(page, lander);
        const r = this.applyProposal(page, who, args, fields, current);
        changedFields = r.changedFields;
        checked = r.checked;
        // Locally no one merges: a changed canonical page is a draft until a person verifies it,
        // and agents are answered from the version a person verified meanwhile.
        if (lander.kind === "github") this.refuseNewCanonical(current, r.next, page);
        written = lander.kind === "folder" ? this.drafted(current, r.next) : r.next;
        keep = lander.kind === "folder" && keepsVerified(current, written);
        return written;
      },
      ...(lander.kind === "folder" ? { copies: () => (keep ? [{ id: page.id, keep: page.path }] : []) } : {}),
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
    if (landed.kind === "applied") return { id: page.id, path: page.path, ...appliedAnswer(landed, statusOf(written)), ...(keep ? { note: waitingNote(page) } : {}) };
    // A literal, as the other answers are: their union keeps the fields a move or attachment adds.
    return { ...prAnswer(landed) };
  }

  /**
   * A text change applied to `current`, the page as the branch it goes on has it: the caller's
   * `edits`, `body`, `content` or `append`, then `frontmatter`, with every check that reads the
   * text (hidden links, the frontmatter, the placeholder, the polish guard). Returns the new text,
   * the fields it changed, and the polish guard's summary.
   */
  private applyProposal(page: Page, who: Identity, args: ProposalText, fields: FieldChanges | undefined, current: string): { next: string; changedFields: string[]; checked: string | undefined } {
    // A link the caller can't see shows in `read` as a placeholder. Checked before
    // anything is applied, so neither a refusal nor whether an edit matched can tell
    // the caller anything about it. On such a page no whole new body or file is taken,
    // and no polish: written from the redacted view, they would overwrite or drop those
    // links, and a polish refusal would name them. `edits`, an append and `frontmatter` are.
    // An append alone adds to the page as it is on the default branch, and writes nothing
    // else: as before `frontmatter`, nothing of the rest is checked, the frontmatter included.
    if (args.append !== undefined && !fields) return { next: `${current.replace(/\s*$/, "")}\n\n${args.append.trim()}\n`, changedFields: [], checked: undefined };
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
    let changedFields: string[] = [];
    let checked: string | undefined;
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
      // An agent reads a page with a change waiting as its verified version, which the file isn't.
      const waiting = args.edits && this.repo.verified?.has(page) ? `; \`${page.id}\` has a change waiting for its owning team to verify, so its file isn't the verified version \`read\` returns: \`read\` it with \`include_stale\` for the file's text (\`draft_content\`), and edit that` : "";
      throw new ToolError("invalid", `${(err as Error).message}${waiting}`);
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
    return { next, changedFields, checked };
  }

  /** `attachments` checked before GitHub is asked anything: each file as it will be committed. */
  private checkUploads(args: { attachments?: unknown; polish?: boolean }): Upload[] {
    if (args.attachments === undefined) return [];
    if (args.polish) throw new ToolError("invalid", "a polish adds no files, so it can't go with `attachments`");
    if (!Array.isArray(args.attachments) || args.attachments.length === 0) throw new ToolError("invalid", "`attachments` is empty");
    if (args.attachments.length > MAX_ATTACHMENTS) throw new ToolError("invalid", `at most ${MAX_ATTACHMENTS} attachments in one change`);
    const uploads: Upload[] = [];
    let total = 0;
    args.attachments.forEach((a: { name?: unknown; data?: unknown } | null, i) => {
      const r = checkAttachment(a?.name, a?.data, i + 1);
      if ("refused" in r) throw new ToolError("invalid", r.refused);
      const name = a!.name as string;
      if (uploads.some((u) => u.name === name)) throw new ToolError("invalid", `attachment \`${name}\` is given twice`);
      total += r.size; // as sent: metadata stripped after doesn't count toward the cap
      uploads.push({ name, bytes: r.bytes });
    });
    if (total > MAX_ATTACHMENTS_TOTAL) throw new ToolError("invalid", `attachments over ${MAX_ATTACHMENTS_TOTAL / 1024 / 1024} MiB in all`);
    return uploads;
  }

  /**
   * propose_edit with `move_to`, `attachments` or `pr_number`: the change as one commit of every
   * file it touches, in a new PR (`openChangePr`) or on the caller's own open PR (`updatePr`).
   * Every read is pinned to the commit the change goes on. Whatever argument was given, the
   * result's protected fields must be the default branch's page's.
   */
  private async proposeChange(
    args: ProposalText & { id: string; reason: string; draft?: boolean; move_to?: string; pr_number?: number },
    ctx: WriteContext,
    fields: FieldChanges | undefined,
    uploads: Upload[],
  ) {
    const { who, page, lander } = ctx;
    const base = lander.base;
    const repo = this.current();
    const org = repo.config.github.org;
    const textChange = args.edits !== undefined || args.body !== undefined || args.content !== undefined || args.append !== undefined || fields !== undefined;
    let dest: string | undefined;
    if (args.move_to !== undefined) {
      const d = checkDestination(repo.config.knowledge_root, args.move_to, page.path);
      if ("refused" in d) throw new ToolError("invalid", d.refused);
      // The page stays its owners': CODEOWNERS must give its new place to the same team.
      const own = resolveTeamOwner(repo.codeowners, d.path, org);
      if (!own.ok || own.team !== page.owner_team)
        throw new ToolError("invalid", `CODEOWNERS ${own.ok ? `assigns @${org}/${own.team}` : "assigns no single team"} \`${args.move_to}\`, not @${org}/${page.owner_team}: move it where @${org}/${page.owner_team} owns`);
      dest = d.path;
      // The copies (local mode) a move rewrites are chosen from this load: one that saw a page or
      // copy change while it read served none, so it can't say which. Refused before anything is read.
      if (lander.kind === "folder" && repo.copiesUnsettled) throw stalePage(page, lander);
    }
    const stale = (p: Pick<Page, "id"> = page) => stalePage(p, lander);
    const same = (text: string | undefined, p: Page = page) => samePage(text, p);
    // What building found, for the PR's title and body and the answer.
    const done = { changedFields: [] as string[], checked: undefined as string | undefined, linked: [] as Page[], attached: [] as string[], textChanged: false, status: null as string | null, copies: [] as CopyOp[] };

    /** The files, from commit `ref` read through `tree` (where `current` is the page), checked against `main` (the default branch's page). */
    const build = async (tree: RepoTree, ref: string, current: string, main: string): Promise<FileChange[]> => {
      const changes: FileChange[] = [];
      let next = current;
      if (textChange) {
        const r = this.applyProposal(page, who, args, fields, current);
        [next, done.changedFields, done.checked] = [r.next, r.changedFields, r.checked];
      }
      done.textChanged = next !== current;
      const finalPath = dest ?? page.path;
      const dir = assetsDir(finalPath);
      let uploadsLeft = uploads;
      // Where a move takes each file: the page's links, the linking pages' and the copies' follow it.
      let moves: Map<string, string> | undefined;
      let moveCopies: CopyOp[] = [];
      if (dest) {
        const assets = await this.attachmentsAt(tree, ref, page);
        await this.destinationFree(tree, ref, base, dest, args.move_to!);
        // An upload of a name the attachments already have: the same bytes move with them; others can't.
        uploadsLeft = uploads.filter((u) => {
          const there = assets.find((a) => a.rel === u.name);
          if (!there) return true;
          if (there.sha === gitBlobSha(u.bytes)) return false;
          throw new ToolError("invalid", `\`${posix.basename(assetsDir(page.path))}/${u.name}\` already exists; give the file another name`);
        });
        moves = planMoves(page.path, dest, assets.map((a) => a.path), uploads.map((u) => u.name));
        const linkers = linkingPages(repo, who, moves, page);
        // The linking pages come from the checkout, the move from commit `ref`: where the two differ,
        // a visible page that links to a moved file at `ref` joins them. A page the checkout doesn't
        // have can't be judged (its audience isn't known), so the move waits for the checkout; a
        // hidden page, or one that didn't load, is never read, as in the checkout.
        for (const path of await this.differsFromCheckout(tree, ref, repo, page)) {
          const v = repo.byPath.get(path);
          if (!v) {
            if (repo.invalid.some((i) => i.path === path)) continue;
            throw new ToolError("unavailable", lander.kind === "folder" ? changedOnDisk(page.id) : `${base} has pages the server's checkout doesn't; update the checkout, then try again`);
          }
          if (v.path === page.path || !canSee(v, who) || linkers.includes(v)) continue;
          const f = await tree.file(path, ref);
          if (!f) continue; // gone at `ref`: nothing there to rewrite
          if (!same(f.text, v)) throw stale(v);
          if (linksTo(f.text.slice(frontmatterSpan(f.text)?.bodyStart ?? 0), v.path, moves)) linkers.push(v);
        }
        // The verified copies follow the move as the pages do (local mode).
        moveCopies = lander.kind === "folder" ? this.copiesForMove(repo, who, page, dest, moves) : [];
        const files = 2 + 2 * assets.length + uploadsLeft.length + linkers.length + moveCopies.length;
        if (files > MAX_PR_FILES) throw new ToolError("invalid", `this move would change ${files} files, and a Docsworth PR changes at most ${MAX_PR_FILES}: move it by hand`);
        // The page's own links, for its new place.
        const head = next.slice(0, frontmatterSpan(next)?.bodyStart ?? 0);
        const own = rewriteLinks(next.slice(head.length), page.path, dest, moves);
        if ("refused" in own) throw new ToolError("invalid", `a link on \`${page.id}\` (${this.linkShown(page, who, own)}) can't be rewritten for its new place: change it first, or move the page by hand`);
        next = head + own.body;
        changes.push({ path: page.path, delete: true }, { path: dest, bytes: Buffer.from(next, "utf8"), from: page.path });
        // Moved as the same blobs, an executable bit kept (in a folder, the file's permissions).
        for (const a of assets) changes.push({ path: a.path, delete: true }, { path: moves.get(a.path)!, blob: a.sha, mode: a.mode, from: a.path });
        // The pages the caller can see that link to it, rewritten from the commit's text.
        for (const v of linkers) {
          const f = await tree.file(v.path, ref);
          if (!f || !same(f.text, v)) throw stale(v);
          const vHead = f.text.slice(0, frontmatterSpan(f.text)?.bodyStart ?? 0);
          const r = rewriteLinks(f.text.slice(vHead.length), v.path, v.path, moves);
          if ("refused" in r) throw new ToolError("invalid", `a link in \`${v.id}\` (${this.linkShown(v, who, r)}) can't be rewritten to follow the move: change it first, or move the page by hand`);
          if (!r.rewritten) continue;
          changes.push({ path: v.path, bytes: Buffer.from(vHead + r.body, "utf8") });
          done.linked.push(v);
        }
      } else if (next !== current) changes.push({ path: page.path, bytes: Buffer.from(next, "utf8") });
      // What the attachments directory holds, from the tree (names and blob ids): the contents API
      // reads no file past 1 MB, and the bytes aren't needed to tell the same file.
      const listed = dest || !uploadsLeft.length ? null : await this.dirAt(tree, ref, dir, uploadsLeft.map((u) => u.name), "attach it");
      if (typeof listed === "string") throw new ToolError("invalid", `\`${posix.basename(dir)}\` is a file, so attachments can't go under it`);
      for (const u of uploadsLeft) {
        const there = listed?.find((e) => e.path === u.name);
        if (there?.type === "blob" && there.sha === gitBlobSha(u.bytes)) continue; // already there, byte for byte
        if (there) throw new ToolError("invalid", `\`${posix.basename(dir)}/${u.name}\` already exists; give the file another name`);
        changes.push({ path: `${dir}/${u.name}`, bytes: u.bytes });
        done.attached.push(u.name);
      }
      // Each upload must be linked from the page as it will be.
      const body = next.slice(frontmatterSpan(next)?.bodyStart ?? 0);
      const linked = new Set(pageLinks(body).filter((d) => d && !EXTERNAL.test(d)).map((d) => resolveLink(finalPath, linkPath(d))));
      for (const u of uploads)
        if (!linked.has(`${dir}/${u.name}`)) {
          // The link as the caller writes it: their text is read where the page is now (a move's
          // rewriting comes after), and a name with a space or parentheses is encoded.
          const segment = writeSegment(posix.basename(assetsDir(page.path)));
          throw new ToolError(
            "invalid",
            segment === null
              ? `attachment \`${u.name}\` can't be linked: this page's name holds \`#\` or \`?\`, which no relative link can name; move the page first`
              : `attachment \`${u.name}\` isn't linked from the page: add \`![…](${EXTERNAL.test(segment) ? "./" : ""}${segment}/${u.name})\``,
          );
        }
      // Locally no one merges: a change to a canonical page (its text, or a file attached) makes it a
      // draft until a person verifies it. A move's own link rewrites don't count, nor the pages'
      // that link to it.
      if (lander.kind === "folder") {
        const own = changes.find((c): c is { path: string; bytes: Buffer } => c.path === finalPath && "bytes" in c);
        const text = own ? own.bytes.toString("utf8") : current;
        const ruled = this.drafted(current, text, done.textChanged || done.attached.length > 0);
        if (ruled !== text) {
          if (own) own.bytes = Buffer.from(ruled, "utf8");
          else changes.push({ path: page.path, bytes: Buffer.from(ruled, "utf8") });
        }
        done.status = statusOf(ruled);
        // The version a person verified is kept for agents meanwhile: the bytes read, or, moved, the
        // text read with its links rewritten for where it goes, as the page's own are.
        done.copies = [...moveCopies];
        if (keepsVerified(current, ruled)) {
          if (!dest) done.copies.push({ id: page.id, keep: page.path });
          else {
            const head = current.slice(0, frontmatterSpan(current)?.bodyStart ?? 0);
            const r = rewriteLinks(current.slice(head.length), page.path, dest, moves!);
            if ("refused" in r) throw new ToolError("invalid", `a link on \`${page.id}\` (${this.linkShown(page, who, r)}) can't be rewritten for its new place: change it first, or move the page by hand`);
            done.copies.push({ id: page.id, fresh: Buffer.from(head + r.body, "utf8") });
          }
        }
      }
      // Whatever was given, and whatever the branch had: the protected fields are the default branch's.
      try {
        assertProtectedFieldsUnchanged(main, next);
      } catch (err) {
        throw new ToolError("invalid", (err as Error).message);
      }
      // And the status, against the default branch's too: a PR head made canonical earlier included.
      if (lander.kind === "github") this.refuseNewCanonical(main, next, page);
      if (!changes.length) throw new ToolError("invalid", EMPTY_CHANGE);
      return changes;
    };

    const what = () => [...(dest ? [`move to ${posix.relative(repo.config.knowledge_root, dest)}`] : []), ...(done.textChanged ? ["proposed edit"] : []), ...(done.attached.length ? ["attach files"] : [])].join(", ");
    const commitMessage = () => `docs(${page.id}): ${what()}\n\n${args.reason.trim()}`;
    const answer = (pr: { pr_url: string; pr_number: number; branch: string; note?: string }) => {
      // What it says of the pages it updated is theirs: it names them, so the session is tainted with them.
      this.taint(done.linked);
      return {
        ...pr,
        ...(dest ? { moved: { from: page.path, to: dest }, links_updated: done.linked.map((p) => p.id) } : {}),
        ...(done.attached.length ? { attached: done.attached } : {}),
      };
    };

    if (args.pr_number !== undefined) {
      // Before anything is read: local mode has no pull requests (every pr_number call comes here).
      if (lander.kind !== "github") throw new ToolError("invalid", NO_PRS);
      const { gh, repo: repoSlug, tree } = lander;
      const pr = await this.ownPr(gh, repoSlug, base, args.pr_number, page, who);
      const main = await tree.file(page.path, base);
      if (!main || !same(main.text)) throw stale();
      const changes = await build(tree, pr.head, pr.text, main.text);
      // The PR stays within check_pr's bound, or neither it nor another update could read it.
      const files = new Set([...pr.files, ...changes.map((c) => c.path)]).size;
      if (files > MAX_PR_FILES) throw new ToolError("invalid", `this would make PR #${pr.number} change ${files} files, and a Docsworth PR changes at most ${MAX_PR_FILES}: open a new one`);
      try {
        await updatePr(gh, { repo: repoSlug, baseBranch: base, prNumber: pr.number, branch: pr.branch, head: pr.head, pageId: page.id, changes, commitMessage: withCredit(commitMessage(), lander.credit) });
      } catch (err) {
        if (err instanceof PrUpdateError) throw new ToolError("unavailable", err.message);
        throw err;
      }
      return { ...answer({ pr_url: pr.url, pr_number: pr.number, branch: pr.branch }), updated: true };
    }

    const landed = await this.landMany(lander, {
      verb: "propose",
      pageId: page.id,
      changes: async (at, tree) => {
        this.beforeBuild?.();
        const main = await tree.file(page.path, at);
        if (!main || !same(main.text)) throw stale();
        return build(tree, at, main.text, main.text);
      },
      ...(lander.kind === "folder" ? { copies: () => done.copies } : {}),
      commitMessage,
      title: () => (dest ? `Move: ${page.title}` : done.textChanged ? `Proposed edit: ${page.title}` : `Attach files: ${page.title}`),
      body: () =>
        [
          `**Page:** \`${page.id}\` (${page.path}), owned by @${org}/${page.owner_team}`,
          ...(dest
            ? [
                "",
                `**Moved:** ${codeSpan(page.path)} → ${codeSpan(dest)}`,
                ...(done.linked.length ? [`**Links updated in:** ${done.linked.map((p) => codeSpan(p.path)).join(", ")}`] : []),
                // The same words whether or not there are any: a count would say a hidden page links here.
                `Links to it written as raw HTML or as docs-site URLs, and links in pages @${who.login} can't see in Docsworth, aren't rewritten here; \`docsworth lint\` reports any left broken.`,
              ]
            : []),
          ...(done.attached.length ? ["", `**Attached:** ${done.attached.map((n) => codeSpan(n)).join(", ")}`] : []),
          "",
          "**Reason given:**",
          "",
          args.reason.trim(),
          ...(done.changedFields.length ? ["", `**Fields changed:** ${done.changedFields.join(", ")}`] : []),
          "",
          `_Opened by Docsworth \`propose_edit\` on behalf of @${who.login}. Nothing merges without owner review._`,
        ].join("\n"),
      draft: args.draft,
    });
    if (landed.kind === "applied") {
      this.taint(done.linked);
      return {
        id: page.id,
        path: dest ?? page.path,
        ...appliedAnswer(landed, done.status),
        ...(dest ? { moved: { from: page.path, to: dest }, links_updated: done.linked.map((p) => p.id) } : {}),
        ...(done.attached.length ? { attached: done.attached } : {}),
        ...(done.copies.some((c) => "keep" in c || "fresh" in c) ? { note: waitingNote({ ...page, path: dest ?? page.path }) } : {}),
      };
    }
    return answer(prAnswer(landed));
  }

  /**
   * The verified copies a move rewrites (local mode): the moved page's, for its new place, and each
   * of the caller's visible pages whose copy links to a moved file, whether or not its draft does.
   * Run inside the folder's lock: the copies on disk must still be the ones the load chose from,
   * every visible page's, or the move is refused as changed on disk and the next load chooses
   * again. A hidden page's copy is neither read nor rewritten, as a hidden page isn't.
   */
  private copiesForMove(repo: Repo, who: Identity, page: Page, dest: string, moves: ReadonlyMap<string, string>): CopyOp[] {
    const visible = visiblePages(repo, who);
    const now = copyBlobs(this.root);
    for (const v of visible) if (now.get(v.id) !== repo.copyBlobs?.get(v.id)) throw new ToolError("unavailable", changedOnDisk(page.id));
    const ops: CopyOp[] = [];
    for (const v of visible) {
      if (!repo.verified?.has(v)) continue;
      const there = copyNow(this.root, v.id);
      if (!("bytes" in there)) throw new ToolError("unavailable", changedOnDisk(page.id));
      const text = there.bytes.toString("utf8");
      const head = text.slice(0, frontmatterSpan(text)?.bodyStart ?? 0);
      const body = text.slice(head.length);
      if (v !== page && !linksTo(body, v.path, moves)) continue;
      const r = rewriteLinks(body, v.path, v === page ? dest : v.path, moves);
      if ("refused" in r)
        throw new ToolError("invalid", `a link in \`${v.id}\`'s verified version (${this.linkShown(v, who, r)}) can't be rewritten to follow the move: change it first, or move the page by hand`);
      if (r.rewritten) ops.push({ id: v.id, rewrite: Buffer.from(head + r.body, "utf8"), expect: there.seen });
    }
    return ops;
  }

  /** How a refusal names a link: as written, or as `[restricted page]` where the caller sees that. */
  private linkShown(page: Page, who: Identity, r: Extract<Rewrite, { refused: unknown }>): string {
    const probe = `[x](<${r.refused.dest.replace(/[<>\n]/g, "")}>)`;
    return this.pageText(page, who, probe) === probe ? `\`${r.refused.dest}\`` : `\`${RESTRICTED}\``;
  }

  /**
   * The files under a page's `.assets/` at commit `ref`, each with its blob. Refused when it holds
   * what a move can't carry as the page's attachment (by `ownsAttachment`, as check_pr will judge
   * the PR): a Markdown file (the loader reads it as a page, maybe one the caller can't see), a
   * file of another `.assets/` nested in it (another page's, by the rule), a link or a submodule.
   * One message, naming nothing in it.
   */
  private async attachmentsAt(tree: RepoTree, ref: string, page: Page): Promise<{ path: string; rel: string; sha: string; mode: "100644" | "100755" }[]> {
    const dir = assetsDir(page.path);
    const entries = await this.dirAt(tree, ref, posix.dirname(dir), [posix.basename(dir)], "move the page");
    const entry = Array.isArray(entries) ? entries.find((e) => e.path === posix.basename(dir)) : undefined;
    if (!entry) return [];
    const cant = new ToolError(
      "invalid",
      `\`${page.id}\`'s attachments directory (\`${posix.basename(dir)}/\`) holds a Markdown file, another \`.assets\` directory, a link or a submodule, which a move doesn't carry: move it by hand`,
    );
    if (entry.type !== "tree") throw cant;
    const t = await tree.tree(entry.sha, { recursive: true });
    if (t.truncated) throw new ToolError("unavailable", `GitHub didn't list all of \`${page.id}\`'s attachments: move it by hand`);
    const files: { path: string; rel: string; sha: string; mode: "100644" | "100755" }[] = [];
    for (const e of t.tree) {
      if (e.type === "tree") continue;
      if (e.type !== "blob" || (e.mode !== "100644" && e.mode !== "100755") || !ownsAttachment(page.path, `${dir}/${e.path}`)) throw cant;
      files.push({ path: `${dir}/${e.path}`, rel: e.path, sha: e.sha, mode: e.mode as "100644" | "100755" });
    }
    return files;
  }

  /**
   * The `.md` files the loader reads (under the knowledge root, outside dot-directories) whose blob
   * at commit `ref` isn't the one the load parsed: changed there since, there and not loaded, or
   * loaded and not there. A listing GitHub gives only in part is refused: a page it leaves out could link to
   * `page`.
   */
  private async differsFromCheckout(tree: RepoTree, ref: string, repo: Repo, page: Page): Promise<string[]> {
    // As configured: the config has normalized it already (never `.`, `./x` or a trailing `/`), and
    // a root may be a dot-directory of its own (`.docs`), which isn't `docs`.
    const root = repo.config.knowledge_root;
    let rootSha: string | null = null;
    if (!root) rootSha = await tree.rootTree(ref);
    else {
      const parent = posix.dirname(root);
      const entries = await this.dirAt(tree, ref, parent === "." ? "" : parent, [posix.basename(root)], "move the page");
      const e = Array.isArray(entries) ? entries.find((x) => x.path === posix.basename(root) && x.type === "tree") : undefined;
      rootSha = e ? e.sha : null;
    }
    const remote = new Map<string, string>();
    if (rootSha) {
      const t = await tree.tree(rootSha, { recursive: true });
      if (t.truncated)
        throw new ToolError("unavailable", `GitHub listed \`${root || "."}\` only in part, so the pages that link to \`${page.id}\` there can't all be found: try again, or move the page by hand`);
      for (const e of t.tree) {
        // As walkMarkdown reads the checkout: files ending .md, no symbolic link, none in a dot-directory.
        if (e.type !== "blob" || e.mode === "120000" || !e.path.endsWith(".md") || e.path.split("/").slice(0, -1).some((s) => s.startsWith("."))) continue;
        remote.set(root ? `${root}/${e.path}` : e.path, e.sha);
      }
    }
    // The version each page was loaded at, which the linking pages were read from: compared with the
    // disk again, a page changed in both places after the load would match itself and be left out.
    // A page built without one is read from disk, as before.
    const local = new Map<string, string>();
    for (const p of [...repo.pages, ...repo.invalid]) {
      if (p.blob) {
        local.set(p.path, p.blob);
        continue;
      }
      try {
        local.set(p.path, gitBlobSha(readFileSync(join(repo.root, p.path))));
      } catch {
        local.set(p.path, "");
      }
    }
    return [...new Set([...remote.keys(), ...local.keys()])].filter((p) => remote.get(p) !== local.get(p));
  }

  /**
   * Nothing at `dest`, nor at its `.assets/`, at commit `ref`, and no file where a directory of it
   * would go. A destination a page the caller can't see holds is refused as "already exists" too,
   * which says a file is there: not an existence oracle past their own access, as a move takes
   * push access (`pushContext`, before any of this), and a token with push access lists every
   * file of the repository through GitHub's own API. A move can't be useful and keep that from
   * them (the owner's decision, 2026-12-10; the security model's "Moving a page").
   */
  private async destinationFree(tree: RepoTree, ref: string, base: string, dest: string, moveTo: string): Promise<void> {
    const entries = await this.dirAt(tree, ref, posix.dirname(dest), [posix.basename(dest), posix.basename(assetsDir(dest))], "move the page");
    if (typeof entries === "string") throw new ToolError("invalid", `\`${posix.relative(this.current().config.knowledge_root, entries)}\` on ${base} is a file, so \`${moveTo}\` can't go under it`);
    if (!entries) return;
    if (entries.some((e) => e.path === posix.basename(dest))) throw new ToolError("invalid", `\`${moveTo}\` already exists on ${base}`);
    const assets = posix.basename(assetsDir(dest));
    if (entries.some((e) => e.path === assets)) throw new ToolError("invalid", `\`${posix.join(posix.dirname(moveTo), assets)}/\` already exists on ${base}`);
  }

  /**
   * A directory's entries at commit `ref`, read down from the root tree one level at a time; null
   * when it doesn't exist, or the path of the first file found where a directory of it would be.
   * GitHub lists a tree too big for it only in part (`truncated`), and an entry missing from such
   * a listing proves nothing: it's refused rather than taken as free, on the way down and for any
   * of `needs` (the names the caller will look for) in the directory itself. `action` is what to do
   * by hand instead; `purpose`, whether the caller wants a name free (a write) or a file (a read).
   */
  private async dirAt(tree: RepoTree, ref: string, dir: string, needs: readonly string[], action: string, purpose: "free" | "read" = "free"): Promise<GitTreeEntry[] | string | null> {
    const partly = (where: string, name: string) =>
      new ToolError(
        "unavailable",
        purpose === "free"
          ? `GitHub listed \`${where || "."}\` only in part, so whether \`${name}\` is free there can't be told: try again, or ${action} by hand`
          : `GitHub listed \`${where || "."}\` only in part, so \`${name}\` can't be found there: try again, or ${action}`,
      );
    let sha = await tree.rootTree(ref);
    const segments = dir.split("/").filter((s) => s && s !== ".");
    for (let i = 0; i < segments.length; i++) {
      const t = await tree.tree(sha);
      const e = t.tree.find((x) => x.path === segments[i]);
      if (!e) {
        if (t.truncated) throw partly(segments.slice(0, i).join("/"), segments[i]!);
        return null;
      }
      if (e.type !== "tree") return segments.slice(0, i + 1).join("/");
      sha = e.sha;
    }
    const t = await tree.tree(sha);
    const missing = needs.filter((n) => !t.tree.some((x) => x.path === n));
    if (t.truncated && missing.length) throw partly(segments.join("/"), missing[0]!);
    return t.tree;
  }

  /**
   * Whether `path` is one of `page`'s own attachments: not a `.md` (a page, wherever it is), and in
   * the page's `.assets/` with no nearer page's (`a.assets/b.assets/x.png` is `a.assets/b.md`'s).
   */
  private ownAttachment(path: string | undefined, page: Page): boolean {
    return path !== undefined && ownsAttachment(page.path, path);
  }

  /** Whether every page a file sits beside is one `who` can see, and none failed to load (ui_attachment's rule). */
  private besideVisible(path: string, who: Identity): boolean {
    const beside = besidePages(this.repo, path);
    return !beside.unreadable && beside.pages.every((p) => canSee(p, who));
  }

  /**
   * Whether the caller opened PR `pr`: in local mode by its author; in team mode, where the server's
   * account opens every PR, by the ledger, which names the person it was opened for and its branch.
   */
  private opener(pr: { number: number; user: { login: string } | null; head: { ref: string } }, who: Identity): boolean {
    const author = pr.user?.login.toLowerCase();
    if (!author) return false;
    if (this.team) return author === this.team.serverLogin.toLowerCase() && this.team.owns(pr.number, pr.head.ref);
    return Boolean(who.login) && author === who.login!.toLowerCase();
  }

  /**
   * PR `n`, if it's an open Docsworth PR of the caller's that changes only `page` and files under
   * its `.assets/` (never a `.md`, which is another page), with the page as its head has it: the
   * head's own blob, parsed as the loader parses it, with the checkout's id, owner and audience.
   * Every refusal is one not_found, so a PR touching a page the caller can't see, or another
   * person's, can't be told from no PR.
   */
  private async ownPr(gh: GitHubClient, repoSlug: string, base: string, n: number, page: Page, who: Identity): Promise<{ number: number; url: string; branch: string; head: string; text: string; files: string[] }> {
    const notFound = () => new ToolError("not_found", `no open Docsworth PR #${n} of yours changes only \`${page.id}\``);
    const getPull = async () => {
      try {
        return await gh.getPull(repoSlug, n);
      } catch (err) {
        if (err instanceof GitHubError && err.status === 404) throw notFound();
        if (err instanceof GitHubError && err.status === 403 && !err.rateLimited && !err.headers?.has("x-github-sso"))
          throw new ToolError("unavailable", `your token can't read pull requests in ${repoSlug}: grant it Pull requests: read`);
        throw err;
      }
    };
    let pr: PullDetail = await getPull();
    try {
      const shaped = (x: PullDetail) =>
        x.state === "open" &&
        !x.merged_at &&
        x.base.ref === base &&
        Boolean(x.head.repo) &&
        x.head.repo!.id === x.base.repo.id &&
        isProposeBranch(x.head.ref, page.id) &&
        this.opener(x, who);
      if (!shaped(pr)) throw notFound();
      // GitHub updates a PR's head, and its files, a moment after its branch moves (seen live:
      // right after an update, the PR still named the commit before it). Read at the PR's head
      // only once it's the branch's, waiting a few seconds for GitHub to catch up. Only for a PR
      // that is already the caller's own, so no other PR answers anything but not_found.
      for (let wait = 1; (await gh.getBranchSha(repoSlug, pr.head.ref)) !== pr.head.sha; wait++) {
        if (wait > OWN_PR_WAITS) throw new ToolError("unavailable", `PR #${n} is still updating on GitHub; try again in a moment`);
        await this.sleep(500 * wait);
        pr = await getPull();
        if (!shaped(pr)) throw notFound();
      }
      const { files, more } = await gh.listPullFiles(repoSlug, n, MAX_PR_FILES + 1);
      if (more || files.length < 1 || files.length > MAX_PR_FILES) throw notFound();
      const attachment = (p: string | undefined) => this.ownAttachment(p, page);
      for (const f of files) {
        if (f.filename === page.path) {
          if (f.status !== "modified") throw notFound();
        } else if (!attachment(f.filename) || (f.previous_filename !== undefined && !attachment(f.previous_filename))) throw notFound();
      }
      const text = decodeContent(await gh.getFile(repoSlug, page.path, pr.head.sha));
      const head = parsePage(page.path, text);
      if (!isPage(head) || head.id !== page.id || head.owner_team !== page.owner_team || head.acl !== page.acl) throw notFound();
      return { number: n, url: pr.html_url, branch: pr.head.ref, head: pr.head.sha, text, files: files.flatMap((f) => [f.filename, ...(f.previous_filename ? [f.previous_filename] : [])]) };
    } catch (err) {
      if (err instanceof ToolError) throw err;
      // Refused past the PR itself (a blob the token can't read, say): the same not_found.
      if (err instanceof GitHubError && err.status >= 400 && err.status < 500 && !err.rateLimited && !err.headers?.has("x-github-sso")) throw notFound();
      throw err;
    }
  }

  /**
   * A new page, as a draft PR. The server names it from the title's whole words (`draftSlug`),
   * numbered `-2`, `-3` where a page holds the name (hidden ones too, on main as well as in the
   * checkout) or a Docsworth draft still open could be at its path. A number says the name is
   * taken, which the caller's push access, or their own folder, already shows them; nothing says
   * by what. The title sets the file name, so CODEOWNERS rules on file names
   * (`runbooks/payments-*`) still apply.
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
    /** Verified in its own PR by the caller, on `owner_team`: opened canonical, citable once merged. GitHub only. */
    verified?: boolean;
    /** The caller's own open draft PR to add the page to, as one commit. GitHub only. */
    pr_number?: number;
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
    const { who, lander } = await this.newWriteContext("draft_page");
    const verified = this.draftVerified(args, who, lander);
    const repo = this.current();
    const acl = args.acl ?? ACL_INTERNAL;
    if (acl !== ACL_INTERNAL && !who.teams.has(acl.toLowerCase()))
      throw new ToolError("forbidden", `a new page's \`acl\` must be \`internal\` or a team you're on, not \`${acl}\``);
    this.refuseLeak("draft_page", acl, "create pages with the same audience");
    // One PR for a team's pages: the caller's own draft PR, checked once, before any name is built.
    const into = args.pr_number !== undefined && lander.kind === "github" ? await this.ownDraftPr(lander, args.pr_number, who, { owner_team: args.owner_team, acl, verified }) : null;

    const today = formatDate(utcToday(this.now()));
    const slug = draftSlug(args.title);
    const body = `${source ? `> Captured from <${source}> on ${today}. Review it before merging.\n\n` : ""}${args.body.replace(/\s*$/, "")}\n`;
    // Every name a page holds, on main too, and every path a draft still open could be at.
    const taken = takenInRepo(repo);
    if (lander.kind === "github" && !(await addTakenOnGitHub(taken, lander.gh, lander.repo, lander.base, repo)))
      throw new ToolError("unavailable", `couldn't read every page on ${lander.base} to name the new page; pull the knowledge repository and try again`);
    const build = (stem: string) =>
      buildNewPage(repo, {
        type: args.type,
        title: args.title,
        id: `${NEW_PAGE_PREFIX[args.type]}-${stem}`,
        slug: stem,
        ownerTeam: args.owner_team,
        status: verified ? "canonical" : "draft",
        dir: args.dir,
        acl,
        description: args.description,
        body,
        now: this.now(),
      });
    // Where CODEOWNERS routes by file name (`runbooks/payments-*`), a name the directory's own rule
    // gives to another team is tried as `<owner_team>-<slug>`, numbered the same way. The owner
    // check in buildNewPage decides, as for the plain name.
    const teamPrefix = slugify(args.owner_team);
    let family = slug;
    let mismatch: Extract<NewPageProblem, { kind: "owner_mismatch" }> | null = null;
    let raced = 0;
    for (let n = 1; n <= DRAFT_NUMBERS; n++) {
      const stem = numbered(family, n);
      if (flatIndex(stem, args)) continue;
      const built = build(stem);
      if (!built.ok) {
        const p = built.problem;
        if (p.kind === "id_taken" || p.kind === "path_taken") continue;
        if (p.kind === "owner_mismatch" && !mismatch) {
          mismatch = p;
          family = `${teamPrefix}-${slug}`;
          n = 0;
          continue;
        }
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
      if (isTaken(taken, built)) continue;
      const commitMessage = `docs(${built.id}): ${verified ? `new page, verified by @${who.login}` : "draft"}\n\n${args.reason.trim()}`;
      if (into) {
        const added = await this.addToDraftPr(lander as GitHubLander, into, built, commitMessage);
        if (added) return { id: built.id, path: built.path, ...added };
        // Taken in the PR or on GitHub since the names were read: the next number, as a race at a write.
        taken.ids.add(built.id);
        taken.paths.add(built.path);
        if (++raced >= DRAFT_NAME_ATTEMPTS) break;
        continue;
      }
      const org = repo.config.github.org;
      try {
        const landed = await this.land(lander, {
          verb: "draft",
          pageId: built.id,
          path: built.path,
          create: true,
          transform: () => {
            // Local mode, under the folder's lock: a page another write saved since the load may hold the id.
            if (lander.kind === "folder" && idHeldOnDisk(this.root, repo.config.knowledge_root, built.id, built.path)) throw new NameTaken();
            return built.content;
          },
          commitMessage,
          title: `${verified ? "New page" : "Draft"}: ${args.title}`,
          body: [
            ...(verified
              ? [
                  `**Citable once merged.** @${who.login} (@${org}/${args.owner_team}) verified this page as it's written here, on ${today}, via Docsworth \`draft_page\`: merging this PR makes it canonical, so agents cite it at once. Read the whole page in the diff before merging.`,
                  "",
                ]
              : []),
            `**New page:** \`${built.id}\` (${built.path}), owned by @${org}/${args.owner_team}${acl === ACL_INTERNAL ? "" : `, visible to @${org}/${acl}`}`,
            "",
            "**Reason given:**",
            "",
            args.reason.trim(),
            ...(source ? ["", `**Source:** <${source}>`] : []),
            "",
            verified
              ? `_Opened by Docsworth \`draft_page\` on behalf of @${who.login}, who is on @${org}/${args.owner_team} and verified it. The page is \`status: canonical\`, so agents cite it once this is merged. Rename its id and file before merging if you like._`
              : `_Opened by Docsworth \`draft_page\` on behalf of @${who.login}. The page is \`status: draft\`, so agents can't cite it until, once this is merged, a member of @${org}/${args.owner_team} verifies it (in the web app, the overview lists the drafts their teams own, and Verify is under the page's notice that it's a draft) and that verify PR is merged, which makes it canonical. Rename its id and file before merging if you like._`,
            "",
            "More pages can be added to this PR by `draft_page` with its `pr_number`: each commit names its page and the reason given.",
          ].join("\n"),
          draft: args.draft ?? true,
        });
        if (landed.kind === "applied") return { id: built.id, path: built.path, ...appliedAnswer(landed, "draft") };
        return { id: built.id, path: built.path, ...prAnswer(landed) };
      } catch (err) {
        // Taken as it was written (a race): the next number, and never which page took it.
        if (!(err instanceof NameTaken || (err instanceof WriteError && err.message === `${built.path} already exists on ${lander.base}`))) throw err;
        taken.ids.add(built.id);
        taken.paths.add(built.path);
        if (++raced >= DRAFT_NAME_ATTEMPTS) break;
      }
    }
    throw new ToolError("unavailable", "couldn't find a free name for the new page; give it a more specific title, or try again");
  }

  /**
   * draft_page's `verified` and `pr_number`, before anything is written. A page verified in its own
   * PR asks of the caller what verify asks (its policy, and the owning team, live): the PR's diff is
   * the whole page, and its merge is the review. In a folder no merge follows the write, so a person
   * verifies the page after, and there are no PRs to add to. Whether the page is verified.
   */
  private draftVerified(args: { owner_team: string; verified?: boolean; pr_number?: number; draft?: boolean }, who: Identity, lander: Lander): boolean {
    if (lander.kind === "folder") {
      if (args.verified) throw new ToolError("forbidden", CANONICAL_BY_VERIFY);
      if (args.pr_number !== undefined) throw new ToolError("invalid", NO_PRS);
      return false;
    }
    if (args.pr_number !== undefined && args.draft !== undefined) throw new ToolError("invalid", "`draft` can't change an open PR; leave it out with `pr_number`");
    if (!args.verified) return false;
    this.permit("verify", who);
    if (!who.teams.has(args.owner_team.toLowerCase()))
      throw new ToolError("forbidden", `only members of @${this.repo.config.github.org}/${args.owner_team} can verify a page for it; leave out \`verified\` to draft it`);
    return true;
  }

  /**
   * PR `n`, if it's an open Docsworth draft PR of the caller's that only adds pages as `want` would
   * be: the same owner and audience, verified alike. Each file is read at the head as the loader
   * would load it: a `.md` under the knowledge root, where the checkout has no page, then parsed from
   * its blob. Every refusal is one not_found, as ownPr's are; the PR is the caller's, so a full one
   * is said as such.
   */
  private async ownDraftPr(lander: GitHubLander, n: number, who: Identity, want: { owner_team: string; acl: string; verified: boolean }): Promise<OwnDraftPr> {
    const { gh, repo: repoSlug, base } = lander;
    if (!Number.isInteger(n) || n < 1 || n > 1e9) throw new ToolError("invalid", "`pr_number` must be a whole number from 1 to 1000000000");
    const notFound = () =>
      new ToolError("not_found", `no open Docsworth draft PR #${n} of yours adds ${want.verified ? "verified pages" : "drafts"} for @${this.repo.config.github.org}/${want.owner_team} to \`${want.acl}\`, as this one would be`);
    const getPull = async () => {
      try {
        return await gh.getPull(repoSlug, n);
      } catch (err) {
        if (err instanceof GitHubError && err.status === 404) throw notFound();
        if (err instanceof GitHubError && err.status === 403 && !err.rateLimited && !err.headers?.has("x-github-sso"))
          throw new ToolError("unavailable", `your token can't read pull requests in ${repoSlug}: grant it Pull requests: read`);
        throw err;
      }
    };
    let pr: PullDetail = await getPull();
    try {
      const shaped = (x: PullDetail) =>
        x.state === "open" && !x.merged_at && x.base.ref === base && Boolean(x.head.repo) && x.head.repo!.id === x.base.repo.id && isDraftBranch(x.head.ref) && this.opener(x, who);
      if (!shaped(pr)) throw notFound();
      // As ownPr: read at the PR's head only once GitHub has caught it up with its branch.
      for (let wait = 1; (await gh.getBranchSha(repoSlug, pr.head.ref)) !== pr.head.sha; wait++) {
        if (wait > OWN_PR_WAITS) throw new ToolError("unavailable", `PR #${n} is still updating on GitHub; try again in a moment`);
        await this.sleep(500 * wait);
        pr = await getPull();
        if (!shaped(pr)) throw notFound();
      }
      const { files, more } = await gh.listPullFiles(repoSlug, n, MAX_PR_FILES + 1);
      if (more || files.length < 1 || files.length > MAX_PR_FILES) throw notFound();
      const repo = this.current();
      const root = repo.config.knowledge_root;
      const ids: string[] = [];
      for (const f of files) {
        const rel = f.filename.startsWith(`${root}/`) ? f.filename.slice(root.length + 1) : null;
        if (f.status !== "added" || !rel || !f.filename.endsWith(".md") || rel.split("/").some((seg) => seg === "" || seg === "." || seg === "..") || repo.byPath.has(f.filename)) throw notFound();
        if (!/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/.test(f.sha)) throw notFound();
        const p = parsePage(f.filename, await gh.getBlob(repoSlug, f.sha, MAX_PAGE_BYTES));
        if (!isPage(p) || p.owner_team !== want.owner_team || p.acl !== want.acl || p.status !== (want.verified ? "canonical" : "draft")) throw notFound();
        ids.push(p.id);
      }
      // The PR stays within check_pr's bound, or neither it nor another add could read it.
      if (files.length >= MAX_PR_FILES) throw new ToolError("invalid", `PR #${n} adds ${files.length} pages, and a Docsworth PR changes at most ${MAX_PR_FILES} files: open a new one`);
      return { number: n, url: pr.html_url, branch: pr.head.ref, head: pr.head.sha, paths: files.map((f) => f.filename), ids };
    } catch (err) {
      if (err instanceof ToolError) throw err;
      // Refused past the PR itself (a blob the token can't read, say): the same not_found.
      if (err instanceof GitHubError && err.status >= 400 && err.status < 500 && !err.rateLimited && !err.headers?.has("x-github-sso")) throw notFound();
      throw err;
    }
  }

  /**
   * A built page added to the caller's own draft PR `into`: one commit on the head that was read,
   * moved fast-forward only. Null where its name is taken (a page of the PR's, a file at the head or
   * on the default branch): draft_page then tries another, and never names it.
   */
  private async addToDraftPr(lander: GitHubLander, into: OwnDraftPr, built: { id: string; path: string; content: string }, commitMessage: string) {
    if (into.paths.includes(built.path) || into.ids.includes(built.id)) return null;
    if ((await lander.tree.file(built.path, into.head)) || (await lander.tree.file(built.path, lander.base))) return null;
    this.beforeDraftAdd?.();
    try {
      await updatePr(lander.gh, {
        repo: lander.repo,
        baseBranch: lander.base,
        prNumber: into.number,
        branch: into.branch,
        head: into.head,
        pageId: built.id,
        kind: "draft",
        changes: [{ path: built.path, bytes: Buffer.from(built.content, "utf8") }],
        commitMessage: withCredit(commitMessage, lander.credit),
      });
    } catch (err) {
      if (err instanceof PrUpdateError) throw new ToolError("unavailable", err.message);
      throw err;
    }
    return { pr_url: into.url, pr_number: into.number, branch: into.branch, updated: true as const };
  }

  /**
   * `version`: the page's version as the caller read it (`ui_page`). Local mode needs it. On GitHub
   * it defaults to the server's checkout as loaded, and a draft's verify PR is refused unless the
   * default branch's file is exactly that: the PR's diff shows only the status and date it changes,
   * so it must not make citable a text nobody read.
   */
  async verify(args: { id: string; version?: string }) {
    // R6: in local mode a person verifies, in the web app or with `docsworth verify`, never an agent.
    if (!this.current().config.github.repo && this.surface !== "http") throw new ToolError("forbidden", "in local mode a person verifies a page: in the web app, or with `docsworth verify`");
    const { who, page, lander } = await this.writeContext("verify", args.id);
    if (!who.teams.has(page.owner_team.toLowerCase())) {
      // Local mode: the person's teams come from their own file, and the CLI's verify needs none.
      const file = lander.kind === "folder" ? (this.identity.localFile?.() ?? null) : null;
      const local = file ? `: add ${page.owner_team.toLowerCase()} to this folder's teams in ${file}, or verify it from a terminal in the folder: docsworth verify ${pathArg(page.path)}` : "";
      throw new ToolError("forbidden", `only members of @${this.repo.config.github.org}/${page.owner_team} can verify \`${page.id}\`${local}`);
    }
    if (lander.kind === "folder") return this.verifyInFolder(who, lander, page, args.version);
    // A canonical page is verified by a record, with no PR. Anything else keeps its PR: a draft
    // made citable is a change to what agents cite, and its owners review it.
    return page.status === "canonical" ? this.verifyByRecord(who, lander, page) : this.verifyByPr(who, lander, page, args.version);
  }

  /**
   * Verify in the folder (local mode): what `docsworth verify` writes (status canonical, last_verified
   * today, the sources' pins moved where a token reads them), and only at the version the person
   * read. Otherwise someone could read version A while an agent saves B, and Verify on A's screen
   * would make B canonical unseen.
   */
  private async verifyInFolder(who: Identity, lander: FolderLander, page: Page, version: string | undefined) {
    if (!version) throw new ToolError("invalid", "in local mode, verify needs `version`: the page's version as you read it (`ui_page`)");
    const today = formatDate(utcToday(this.now()));
    // Sources, as the CLI pins them: where a token reads them, else left, saying why.
    let plan: { pins: Pin[]; left: PinLeft[] } = { pins: [], left: [] };
    if (page.sources?.length) {
      const client = await sourcesClient(this.current().config, process.env, this.root);
      plan =
        "gh" in client
          ? await resolvePins(page.sources, client.gh)
          : { pins: [], left: page.sources.map((s) => ({ repo: s.repo, path: s.path, from: s.commit, reason: `not read: ${client.why}`, confirmed: false })) };
    }
    const done: { out?: Rewritten; unchanged?: boolean } = {};
    const landing = this.land(lander, {
      verb: "verify",
      pageId: page.id,
      path: page.path,
      transform: (current) => {
        if (pageVersion(this.root, page.path, gitBlobSha(Buffer.from(current, "utf8"))) !== version)
          throw new ToolError("unavailable", `\`${page.id}\` changed since you opened it; reload it and read the change before verifying`);
        if (!samePage(current, page)) throw stalePage(page, lander);
        const out = verified(current, today, plan.pins);
        if ("reason" in out) throw new ToolError("invalid", `can't verify \`${page.id}\`: ${out.reason}`);
        done.out = out;
        // Canonical and verified today already, its pins where they are: nothing to write, which is
        // no refusal (the CLI says it's unchanged).
        done.unchanged = out.text === current;
        return out.text;
      },
      // The page's verified copy goes with it (an orphan too): the change it held back is accepted.
      // That lands even when the page needed no rewrite.
      copies: () => [{ id: page.id, remove: true }],
      commitMessage: `docs(${page.id}): verified ${today}`,
      title: "",
      body: "",
    });
    const landed = await landing.catch((err: unknown) => {
      if (done.unchanged && err instanceof ToolError && err.message === EMPTY_CHANGE) return null;
      throw err;
    });
    const sources = page.sources?.length || page.sourcesProblem ? verifiedSources(page, plan, done.out!) : null;
    // What it says of the sources is the page's, so the session is tainted as a read of it would be.
    if (sources) this.taint([page]);
    if (!landed || done.unchanged)
      return { id: page.id, path: page.path, applied: true as const, status: "canonical", history: landed?.kind === "applied" ? landed.history : null, last_verified: today, unchanged: true as const, ...(sources ? { sources } : {}) };
    return { id: page.id, path: page.path, ...appliedAnswer(landed, "canonical"), last_verified: today, ...(sources ? { sources } : {}) };
  }

  /**
   * Discard the change waiting on page `id` (local mode, the web app's): its verified copy becomes
   * the page again and is removed, in one write, and only at the versions the person was shown, the
   * file's (`version`, as verify takes it) and the copy's (`verified_version`, ui_page's). Its owning
   * team's, as verify is. Files the change attached stay in the page's `.assets/`.
   */
  async discard(args: { id: string; version: string; verified_version: string }) {
    // A person's, as verify is: never an agent's (R3). The tool is only on the web app's sessions.
    if (this.surface !== "http") throw new ToolError("forbidden", "in local mode a person discards a waiting change, in the web app");
    const { who, page, lander } = await this.writeContext("ui_discard", args.id);
    if (lander.kind !== "folder") throw new ToolError("invalid", "discard is local mode's: on GitHub, a change waits in its pull request, which its owners close");
    if (!who.teams.has(page.owner_team.toLowerCase())) {
      const file = this.identity.localFile?.() ?? null;
      throw new ToolError("forbidden", `only members of @${this.repo.config.github.org}/${page.owner_team} can discard a change to \`${page.id}\`${file ? `: add ${page.owner_team.toLowerCase()} to this folder's teams in ${file}` : ""}`);
    }
    const changed = new ToolError("unavailable", `\`${page.id}\` changed since you opened it; reload it and look at the change again before discarding it`);
    const none = (why: string) => new ToolError("invalid", `\`${page.id}\` has no change waiting for its owners: ${why}`);
    const done: { restored?: Page } = {};
    const landed = await this.land(lander, {
      verb: "discard",
      pageId: page.id,
      path: page.path,
      // Under the folder's lock, the page and its copy as they are now: both the versions shown, and
      // a copy agents are answered from (repo.ts, servedCopy), or nothing is written.
      transform: (current) => {
        if (pageVersion(this.root, page.path, gitBlobSha(Buffer.from(current, "utf8"))) !== args.version) throw changed;
        if (!samePage(current, page)) throw stalePage(page, lander);
        const now = copyNow(this.root, page.id);
        if (now.seen === null) throw none("it has no verified copy");
        if (!("bytes" in now) || now.seen !== args.verified_version) throw changed;
        // samePage parsed this text as the page already: a page, then.
        const copy = servedCopy(parsePage(page.path, current) as Page, now.bytes);
        if ("problem" in copy) throw none(`its verified copy is one agents aren't answered from: ${copy.problem}`);
        done.restored = copy.page;
        return now.bytes.toString("utf8");
      },
      copies: () => [{ id: page.id, remove: true, expect: args.verified_version }],
      commitMessage: `docs(${page.id}): discarded a waiting change`,
      title: "",
      body: "",
    });
    return { id: page.id, path: page.path, ...appliedAnswer(landed, "canonical"), last_verified: done.restored!.last_verified };
  }

  /**
   * Verify by a record on RECORDS_BRANCH (recordVerification), never the default branch: who, for
   * which team, on which day, at the default branch's head, and the source pins it moved. The page
   * is read at that head, pinned, and must still be the page the caller sees here (id, owner,
   * audience) and canonical. This server counts the record from its next answer on, and fetches
   * the branch in the background so the clone, and the other servers reading it, have it too.
   */
  private async verifyByRecord(who: Identity, lander: GitHubLander, page: Page) {
    const { gh, repo: repoSlug, base } = lander;
    const today = formatDate(utcToday(this.now()));
    // A record no reviewer reads: never dated after the real day (`--as-of` set ahead), which every
    // other reader would count from that day on, for a whole review period nobody checked.
    if (today > formatDate(utcToday(new Date()))) throw new ToolError("unavailable", `this server answers as of ${today}, after today: verify records only today's date`);
    // The default branch by every name it goes by, GitHub's read now: the records branch is never it.
    const info = await gh.getRepo(repoSlug);
    const defaults = [...new Set([base, info.default_branch])];
    if (defaults.includes(RECORDS_BRANCH)) throw new ToolError("unavailable", recordsAreDefault);
    const head = await gh.getBranchSha(repoSlug, base);
    const there = parsePage(page.path, decodeContent(await gh.getFile(repoSlug, page.path, head)));
    if (!isPage(there) || there.id !== page.id || there.owner_team !== page.owner_team || there.acl !== page.acl || there.status !== "canonical")
      throw new ToolError("unavailable", `\`${page.id}\` on ${base} no longer matches the server's checkout; update the checkout, then try again`);
    // Pins come from the page as loaded, which the caller may see: resolved from the pins in
    // effect (a record's, if one moved them), stored from the commits the file names.
    const plan = page.sources?.length ? await resolvePins(page.sources, gh, { knowledgeRepo: repoSlug, ...this.readGate() }) : { pins: [], left: [] };
    const pinsFor = (prior: readonly RecordPin[]) => (page.sourcesProblem ? { store: [], moved: [], left: [] } : recordPins(there.sources ?? [], page, plan.pins, prior));
    const pins = pinsFor([]);
    const recordWith = (prior: readonly RecordPin[]): VerificationRecord => {
      const store = pinsFor(prior).store;
      return { format: RECORD_FORMAT, id: page.id, path: page.path, verified: today, by: who.login!, team: page.owner_team, commit: head, ...(store.length ? { sources: store } : {}) };
    };
    // The page's record on the branch as it is when written, which this checkout may not have
    // fetched: its pins are carried where this verify moves none, if it's a record that counts.
    const priorPins = (existing: Buffer | null) => {
      const r = existing ? parseRecord(existing) : null;
      return r && recordCounts(there, r, today) ? (r.sources ?? []) : [];
    };
    // One write of this page's record at a time in this server, remembered as soon as it lands.
    const written = await this.loader.writeRecordOf(page.id, async () => {
      let record = recordWith([]);
      let done: { commit: string };
      try {
        done = await recordVerification(gh, {
          repo: repoSlug,
          defaults,
          id: page.id,
          content: (existing) => serializeRecord((record = recordWith(priorPins(existing)))),
          message: withCredit(`verify(${page.id}): ${today} by @${who.login}`, lander.credit),
        });
      } catch (err) {
        if (err instanceof WriteError) throw new ToolError("unavailable", err.message);
        throw err;
      }
      this.loader.remember(record, done.commit);
      return done;
    });
    const remote = this.repo.records?.remote;
    if (remote) void this.fetchRecords(this.root, remote).then(() => this.loader.invalidate());
    const sources = page.sources?.length || page.sourcesProblem ? verifiedSources(page, plan, { text: "", moved: pins.moved, left: pins.left }) : null;
    // What it says of the sources is the page's, so the session is tainted as a read of it would be.
    if (sources) this.taint([page]);
    return {
      id: page.id,
      last_verified: today,
      recorded: { branch: RECORDS_BRANCH, commit: written.commit, url: `${info.html_url}/blob/${written.commit}/${recordPath(page.id)}` },
      ...(sources ? { sources } : {}),
    };
  }

  /**
   * Verify by a PR that makes the page canonical, sets last_verified to today and moves the sources'
   * pins: a page that isn't canonical (a deprecated one is refused, as in a folder).
   */
  private async verifyByPr(who: Identity, lander: GitHubLander, page: Page, version: string | undefined) {
    const { gh, repo: repoSlug, base } = lander;
    // One verify PR per page at a time: a second press of Verify opened a second, identical PR. The
    // refusal says what to do with the open one: merge it while main's page is still the text it
    // verified, close it once it's outdated (check_pr's word, and its note's), and either where GitHub
    // won't say which.
    const open = await this.openVerifyPr(gh, repoSlug, base, page);
    if (open) {
      const { pr, files } = open;
      const outdated = await this.verifyOutdated(gh, repoSlug, base, pr.head.sha, files).catch((err: unknown) => {
        if (!(err instanceof GitHubError)) throw err;
        process.stderr.write(`docsworth: verify: couldn't tell whether #${pr.number} is outdated (${err.message})\n`);
        return null;
      });
      const url = /^https:\/\//.test(pr.html_url) ? ` (${pr.html_url})` : "";
      const then =
        outdated === false
          ? ", and the page on main is still the text it verified. Merge it to make the page canonical"
          : outdated
            ? ", but merging it now would make citable text its verifier didn't read: the page changed on main since it opened, or the PR did. Close it, read the page again, then verify again"
            : ". Merge it to make the page canonical, or, if the page changed since it was opened, close it and verify again";
      throw new ToolError("invalid", `a verify PR for \`${page.id}\` is already open: #${pr.number}${url}${then}`);
    }
    const today = formatDate(utcToday(this.now()));
    // Pins come from the page as loaded, which the caller may see. A source's repo and path are
    // shown only once its repo is confirmed as another repository than this one.
    const plan = page.sources?.length ? await resolvePins(page.sources, gh, { knowledgeRepo: repoSlug, ...this.readGate() }) : { pins: [], left: [] };
    const done: { out?: Rewritten; read?: string; wrote?: string } = {};
    /** After the transform: where the pins went. */
    const summary = () => (page.sources?.length || page.sourcesProblem ? verifiedSources(page, plan, done.out!) : null);
    const landed = await this.land(lander, {
      verb: "verify",
      pageId: page.id,
      path: page.path,
      transform: (current) => {
        // The page on the default branch must be the one checked above: the same id, owner and
        // audience. Otherwise nothing of it is read, and the checkout is what needs updating.
        const now = parsePage(page.path, current);
        if (!isPage(now) || now.id !== page.id || now.owner_team !== page.owner_team || now.acl !== page.acl)
          throw new ToolError("unavailable", `\`${page.id}\` on ${base} no longer matches the server's checkout; update the checkout, then try again`);
        // The text the caller read, byte for byte: what the web app sent, else the checkout as loaded.
        const read = version ?? page.blob;
        done.read = gitBlobSha(Buffer.from(current, "utf8"));
        if (read && done.read !== read)
          throw new ToolError("unavailable", `\`${page.id}\` on ${base} isn't the text you read; update the checkout, read it again, then verify`);
        // What verify writes in a folder and from the CLI: canonical, reviewed today, refused for a
        // deprecated page. A draft's verify PR is how its owners make it citable.
        const out = verified(current, today, plan.pins);
        if ("reason" in out) throw new ToolError("invalid", `can't verify \`${page.id}\`: ${out.reason}`);
        done.out = out;
        done.wrote = gitBlobSha(Buffer.from(out.text, "utf8"));
        return out.text;
      },
      commitMessage: () => verifyCommitMessage(page.id, today, done.read!, done.wrote!),
      title: `Verify: ${page.title} (${today})`,
      body: () => {
        const sources = summary();
        // The check above runs as the PR opens; GitHub merges it cleanly over a later change to the
        // page's body, so whoever merges it is told, where they merge it (check_pr: `outdated`).
        const said =
          `@${who.login} (@${this.repo.config.github.org}/${page.owner_team}) verified \`${page.id}\` on ${today} via Docsworth \`verify\`.\n\n` +
          `Merge this only while \`${page.path}\` on \`${base}\` is the text verified. GitHub would also merge it over a later change to the page, which this diff doesn't show, and make that change citable unread. Docsworth's \`check_pr\`, and the page's Pending changes in the web app, call this PR outdated once that's so: then close it, and verify again.`;
        return sources ? `${said}\n\n**Sources**\n\n${sourceLines(sources).join("\n")}\n` : said;
      },
    });
    const sources = summary();
    // What it says of the sources is the page's, so the session is tainted as a read of it would be.
    if (sources) this.taint([page]);
    return { ...prAnswer(landed), last_verified: today, ...(sources ? { sources } : {}) };
  }

  /**
   * An open verify PR that changes `page`, with its files, or null: Docsworth's by its branch's shape, as ui_page_prs
   * reads it, and this page's by its own files, never by the page id in its branch's name. Where
   * GitHub doesn't list them, or a PR's files, or has more open than one page of them, it may miss
   * one, and says so on stderr for what it couldn't read: a duplicate PR, which its owners close,
   * costs less than a verify refused because nothing could be checked.
   */
  private async openVerifyPr(gh: GitHubClient, repoSlug: string, base: string, page: Page): Promise<{ pr: PullListed; files: readonly PullFile[] } | null> {
    const unread = (what: string, err: unknown, then: string) => {
      if (!(err instanceof GitHubError)) throw err;
      process.stderr.write(`docsworth: verify: couldn't ${what} to look for a verify PR of \`${page.id}\` (${err.message}); ${then}\n`);
    };
    let listed: { pulls: PullListed[] };
    try {
      listed = await gh.listOpenPulls(repoSlug, base, 100);
    } catch (err) {
      unread("list the open pull requests", err, "opening one anyway");
      return null;
    }
    for (const pr of listed.pulls) {
      if (docsworthKind(pr, base) !== "verify") continue;
      let files: readonly PullFile[] | null;
      try {
        files = await this.filesOf(gh, repoSlug, pr);
      } catch (err) {
        unread(`read the files of #${pr.number}`, err, "passing over it");
        continue;
      }
      if (files?.some((f) => f.filename === page.path || f.previous_filename === page.path)) return { pr, files };
    }
    return null;
  }

  /**
   * The open Docsworth PRs that change page `id` (ui_page_prs, for the web app). A PR is
   * Docsworth's by check_pr's test of its shape and file count, and changes the page when one of
   * its own files is the page's, now or before a rename, whatever its branch says. Each is said by
   * number, link, kind, opener, date and whether it's a draft: no title, branch or other file,
   * which could name a page the caller can't see. Taints with the page alone, as reading it does.
   * Without GitHub (local mode, or a token that can't read pull requests) it says so, `checked:
   * false` and why, for a view to show; GitHub not answering is still an error.
   */
  async uiPagePrs(args: { id: string }) {
    const who = await this.identity.get();
    this.permit("ui_page_prs", who);
    // Hidden and unknown alike, before GitHub is asked anything.
    const asked = this.resolve(args.id, who);
    const gh = this.identity.github;
    const repoSlug = this.current().config.github.repo;
    // Where there's no GitHub to ask, the answer says why, for the page rail to show.
    if (who.mode !== "github" || !gh || !repoSlug) return { id: args.id, checked: false as const, why: "open pull requests need github.repo in .knowledge/config.yaml and a GitHub token" };
    let found: { pr: PullListed; kind: CheckPrResult["kind"]; files: readonly PullFile[] | null }[];
    let more: boolean;
    // The page's verify PRs, by number: whether each would make citable text nobody read.
    const outdated = new Map<number, boolean>();
    try {
      const base = await this.baseBranch(gh, repoSlug);
      const listed = await gh.listOpenPulls(repoSlug, base, 100);
      more = listed.more;
      const ours = listed.pulls.flatMap((pr) => {
        const kind = docsworthKind(pr, base);
        return kind ? [{ pr, kind }] : [];
      });
      found = [];
      for (let i = 0; i < ours.length; i += 8)
        found.push(...(await Promise.all(ours.slice(i, i + 8).map(async (o) => ({ ...o, files: await this.filesOf(gh, repoSlug, o.pr) })))));
      for (const f of found)
        if (f.kind === "verify" && f.files?.some((file) => file.filename === asked.path)) outdated.set(f.pr.number, await this.verifyOutdated(gh, repoSlug, base, f.pr.head.sha, f.files));
    } catch (err) {
      if (err instanceof GitHubError && err.status === 403 && !err.rateLimited && !err.headers?.has("x-github-sso"))
        return { id: args.id, checked: false as const, why: `your token can't read pull requests in ${repoSlug}: grant it Pull requests: read` };
      if (!(err instanceof GitHubError)) process.stderr.write(`docsworth: ui_page_prs: ${(err as Error)?.stack ?? String(err)}\n`);
      throw new ToolError("unavailable", "GitHub didn't answer while listing open pull requests; try again");
    }
    // After the last await: the page as the repo is now.
    const page = this.resolve(args.id, who);
    const prs = found
      // The page, or a file of its own attachments the viewer may hear of: a PR of the caller's
      // that changes only those is one the editor can add to.
      .filter((f) => f.files?.some((file) => [file.filename, file.previous_filename].some((p) => p === page.path || (this.ownAttachment(p, page) && this.besideVisible(p!, who)))))
      .map(({ pr, kind }) => ({
        number: pr.number,
        url: /^https:\/\//.test(pr.html_url) ? pr.html_url : null,
        kind,
        author: pr.user?.login ?? null,
        opened: pr.created_at,
        draft: Boolean(pr.draft),
        // The caller's own, to add to: in team mode by the ledger, since the server's account opened it.
        yours: this.opener(pr, who),
        // A verify PR not checked above (the page moved since it was asked about, or the PR changes
        // only its attachments) has nothing vouching for it: outdated.
        ...(kind === "verify" ? { outdated: outdated.get(pr.number) ?? true } : {}),
        ...(this.team ? { for: pr.user?.login.toLowerCase() === this.team.serverLogin.toLowerCase() ? this.team.forOf(pr.number) : null } : {}),
      }));
    this.taint([page]);
    return { id: page.id, checked: true as const, prs, truncated: more };
  }

  /**
   * Whether an open verify PR would now make citable text its verifier didn't read. verifyByPr opens
   * one only on the text read, and its commit's message records the blobs of that text and of the
   * page it wrote (`verifyCommitMessage`). But GitHub merges it as long as nothing else touches the
   * lines it changes: a change to the page's body merged on the default branch since still merges
   * with it, and the PR's diff still shows only the status and date. So it's outdated unless its
   * head records both, it modifies the page alone, its page is the blob verify wrote, and the page
   * on the default branch is the blob read. A rebase or an amend keeps the record, and is held to it
   * (an amend that keeps the message can change the page); a commit added since, GitHub's "Update
   * branch" merge, or a PR opened before verify recorded them has none, and nothing vouches for it.
   */
  private async verifyOutdated(gh: GitHubClient, repoSlug: string, base: string, head: string, files: readonly PullFile[]): Promise<boolean> {
    // Not the shape Docsworth opens, so not one it vouches for; and another file's history could tell
    // of a page the caller can't see (ui_page_prs lists a PR by the page alone), so none is read.
    const [file] = files;
    if (files.length !== 1) return true;
    const record = verifyRecord((await gh.getCommit(repoSlug, head)).message);
    // The PR's file list gives the page's blob at its head; a head with no record matches nothing.
    if (file!.sha !== record.wrote) return true;
    // A blob id only: the page's text is never read here.
    const now = await gh.getFile(repoSlug, file!.filename, base).then((f) => f.sha, (err: unknown) => (err instanceof GitHubError && err.status === 404 ? null : Promise.reject(err)));
    return now !== record.read;
  }

  /** A PR's files against its base (one page of them), or null past MAX_PR_FILES; a PR gone since is none. */
  private async filesOf(gh: GitHubClient, repoSlug: string, pr: PullListed): Promise<readonly PullFile[] | null> {
    const key = `${repoSlug}#${pr.number}@${pr.head.sha}^${pr.base.sha}`;
    if (prFiles.has(key)) return prFiles.get(key)!;
    let files: readonly PullFile[] | null;
    try {
      const page = await gh.listPullFiles(repoSlug, pr.number, MAX_PR_FILES + 1);
      files = page.more || page.files.length > MAX_PR_FILES ? null : page.files;
    } catch (err) {
      if (err instanceof GitHubError && err.status === 404) return [];
      throw err;
    }
    prFiles.set(key, files);
    if (prFiles.size > PR_FILES_KEPT) prFiles.delete(prFiles.keys().next().value!);
    return files;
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
    // Docsworth's shape (docsworthKind), and a few files.
    const kind = docsworthKind(pr, base);
    if (!kind) throw notFound();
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
    const underRoot = (p: string | undefined): p is string => p !== undefined && p.startsWith(`${root}/`) && !p.split("/").some((seg) => seg === "" || seg === "." || seg === "..");
    const isMd = (p: string | undefined) => p !== undefined && p.endsWith(".md");
    // A path the caller can't be told about: a page that didn't load (no trustworthy ACL), or one they can't see.
    const unknowable = (p: string) => invalid.has(p) || (repo.byPath.has(p) && !visible.has(p));
    // A page as the PR has it, by blob sha (no path lookup to follow), through the loader's own parser.
    const pageAt = async (path: string, sha: string) => {
      if (!/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/.test(sha)) throw notFound();
      const p = parsePage(path, await gh.getBlob(repoSlug, sha, MAX_PAGE_BYTES));
      if (!isPage(p) || !canSee(p, who)) throw notFound();
      return p;
    };
    // Pages first, a file being one by its name on either side of a rename; attachments after,
    // owned through the pages the PR changes. Docsworth adds, modifies and moves pages; it
    // removes one only as the old side of a move, which GitHub lists as removed plus added when
    // the move changed it a lot.
    const pageFiles = files.filter((f) => isMd(f.filename) || isMd(f.previous_filename));
    const removed = pageFiles.filter((f) => f.status === "removed");
    const paired = new Set<(typeof files)[number]>();
    const carriers = new Set<string>(); // page paths whose `.assets/` this PR may change
    for (const f of pageFiles) {
      if (!underRoot(f.filename) || !isMd(f.filename)) throw notFound();
      if (f.status === "removed") continue;
      if (f.status !== "added" && f.status !== "modified" && f.status !== "renamed") throw notFound();
      let from: string | null = null;
      if (f.status === "renamed") {
        if (!underRoot(f.previous_filename) || !isMd(f.previous_filename)) throw notFound();
        from = f.previous_filename;
      }
      const head = await pageAt(f.filename, f.sha);
      if (f.status === "added")
        for (const r of removed) {
          if (paired.has(r)) continue;
          const old = await pageAt(r.filename, r.sha);
          if (old.id !== head.id) continue;
          from = r.filename;
          paired.add(r);
          acls.push(old.acl);
          break;
        }
      if (f.status === "modified") {
        const seen = visible.get(f.filename);
        if (!seen || head.id !== seen.id) throw notFound();
        pages.push({ id: seen.id, title: this.titleOf(seen, who), path: f.filename, owner_team: seen.owner_team, change: "modified", on_default: true });
        acls.push(head.acl, seen.acl);
        carriers.add(f.filename);
      } else if (from === null) {
        // A new page: its path must not be an invalid page, nor a page the caller can't see.
        const seen = visible.get(f.filename);
        if (unknowable(f.filename) || (seen && head.id !== seen.id)) throw notFound();
        const p = seen ?? head;
        pages.push({ id: p.id, title: this.titleOf(p, who), path: f.filename, owner_team: p.owner_team, change: "added", on_default: Boolean(seen) });
        acls.push(head.acl, ...(seen ? [seen.acl] : []));
        carriers.add(f.filename);
      } else {
        // A move: the checkout has the page at the old path (before the merge, or a stale checkout
        // after it) or at the new one (refreshed after it), with the head's id; neither path is a
        // page the caller can't be told about.
        if (unknowable(from) || unknowable(f.filename)) throw notFound();
        const seen = [visible.get(from), visible.get(f.filename)].find((p) => p?.id === head.id);
        if (!seen) throw notFound();
        pages.push({ id: seen.id, title: this.titleOf(seen, who), path: f.filename, from, owner_team: seen.owner_team, change: "moved", on_default: true });
        acls.push(head.acl, seen.acl);
        carriers.add(from).add(f.filename);
      }
    }
    if (removed.some((r) => !paired.has(r))) throw notFound();
    // Attachments: a file that isn't a page, under `<stem>.assets/` of a page this PR changes (on
    // either side of a move) or one the caller can see; for a rename or copy, its source too.
    const attached = new Map<string, Page>();
    const owned = (p: string | undefined) => {
      if (!underRoot(p)) return false;
      const owner = attachmentOwner(p);
      if (!owner) return false;
      if (carriers.has(owner)) return true;
      const seen = visible.get(owner);
      if (seen) attached.set(owner, seen);
      return Boolean(seen);
    };
    for (const f of files.filter((x) => !pageFiles.includes(x))) {
      if (!["added", "modified", "removed", "renamed", "copied"].includes(f.status) || !owned(f.filename)) throw notFound();
      if ((f.status === "renamed" || f.status === "copied") && !owned(f.previous_filename)) throw notFound();
    }
    for (const [path, p] of attached) {
      pages.push({ id: p.id, title: this.titleOf(p, who), path, owner_team: p.owner_team, change: "attached", on_default: true });
      acls.push(p.acl);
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
    const outdated = kind === "verify" && state === "open" ? await this.verifyOutdated(gh, repoSlug, base, pr.head.sha, files) : undefined;
    const owners = [...new Set(pages.map((p) => `@${repo.config.github.org}/${p.owner_team}`))].join(", ");
    const note =
      state === "merged"
        ? "Merged: the change is on the default branch."
        : state === "closed"
          ? "Closed without merging: the change wasn't made."
          : outdated
            ? `Open, but merging it now would make citable text its verifier didn't read: the page changed on ${base} since this verify PR opened, or the PR did. Close it, read the page again, then verify again.`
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
      ...(outdated === undefined ? {} : { outdated }),
    };
  }
}

const sameSource = (a: { repo: string; path: string }, b: { repo: string; path: string }) => a.repo.toLowerCase() === b.repo.toLowerCase() && a.path === b.path;

/**
 * The source pins a new record carries, and what this verify did, kept apart. `pins` were resolved
 * from the pins in effect on the page as loaded (a record's, where one moved them). The record
 * stores each from the commit the file on the default branch names (`head`), which is what readers
 * can match, to the commit it's verified against: one this verify moved, or one an earlier record
 * moved and this one couldn't (carried). A source whose file commit isn't the one the checkout has
 * changed since it was read, and stays. `moved` and `left` are this verify's own, for its answer: a
 * carried pin is in neither.
 */
export function recordPins(
  head: readonly Source[],
  page: Page,
  pins: readonly Pin[],
  prior: readonly RecordPin[] = [],
): { store: RecordPin[]; moved: Pin[]; left: { pin: Pin; reason: string }[] } {
  const file = page.frontmatter_sources ?? page.sources ?? [];
  const inEffect = page.sources ?? [];
  const store: RecordPin[] = [];
  const moved: Pin[] = [];
  const left: { pin: Pin; reason: string }[] = [];
  for (const pin of pins) {
    const there = head.find((s) => sameSource(s, pin));
    const here = file.find((s) => sameSource(s, pin));
    if (!there || !here || there.commit !== here.commit) left.push({ pin, reason: PIN_CHANGED });
    else {
      store.push({ repo: there.repo, path: there.path, from: there.commit, to: pin.to });
      moved.push(pin);
    }
  }
  for (const there of head) {
    if (store.some((p) => sameSource(p, there))) continue;
    // The branch's record moved it: the newest word on it, which this checkout may not have read.
    const before = prior.find((p) => sameSource(p, there) && p.from === there.commit);
    if (before) {
      store.push({ repo: there.repo, path: there.path, from: there.commit, to: before.to });
      continue;
    }
    const here = file.find((s) => sameSource(s, there));
    const now = inEffect.find((s) => sameSource(s, there));
    if (here && now && here.commit === there.commit && now.commit !== there.commit) store.push({ repo: there.repo, path: there.path, from: there.commit, to: now.commit });
  }
  return { store, moved, left };
}

/** Where verify's pins went: those it moved, and those that stay, each source shown only where its repo was confirmed. */
export interface VerifiedSources {
  repinned: Pin[];
  left: ({ repo: string; path: string; reason: string } | { reason: string })[];
}

function verifiedSources(page: Page, plan: Awaited<ReturnType<typeof resolvePins>>, out: Rewritten): VerifiedSources {
  if (page.sourcesProblem) return { repinned: [], left: [{ reason: "the page's `sources` isn't valid, so no pin moved: run `docsworth lint`" }] };
  return {
    repinned: out.moved,
    left: [
      ...plan.left.map((l) => (l.confirmed ? { repo: l.repo, path: l.path, reason: l.reason } : { reason: l.reason })),
      // Pins resolved, so their repos were confirmed, that the page as GitHub has it couldn't take.
      ...out.left.map((l) => ({ repo: l.pin.repo, path: l.pin.path, reason: l.reason })),
    ],
  };
}

/** The PR body's lines for verify's sources: repos and paths as code spans, which render nothing but their text. */
function sourceLines(s: VerifiedSources): string[] {
  return [
    ...s.repinned.map((p) => `- Moved the pin of ${codeSpan(p.path)} in ${codeSpan(p.repo)} from \`${p.from.slice(0, 7)}\` to \`${p.to.slice(0, 7)}\`.${changeNote(p.change)}`),
    ...s.left.map((l) => ("repo" in l ? `- Left the pin of ${codeSpan(l.path)} in ${codeSpan(l.repo)}: ${l.reason}.` : `- Left a source's pin: ${l.reason}.`)),
  ];
}

/** What verify knew of a repinned file, for the PR's reviewer: once it merges, stale no longer reports the change. */
function changeNote(c: PinChange | undefined): string {
  if (!c) return "";
  if (c.state === "unchanged") return " The file is unchanged.";
  if (c.state === "unchecked") return ` Whether the file changed couldn't be read: ${c.reason}.`;
  // GitHub's URL for the repository and two commit ids: an autolink, unless it holds what would end one.
  const link = /^https:\/\/[^\s<>]+$/.test(c.compare_url) ? `<${c.compare_url}>` : codeSpan(c.compare_url);
  return ` The file changed in between: check the page against ${link}.`;
}
