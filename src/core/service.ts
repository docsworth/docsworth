import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, mkdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, posix, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { Worker } from "node:worker_threads";
import { type WrittenFrom, writtenFrom } from "./agents.js";
import { canSee, type Identity, onlyVisible, redactLinks, RESTRICTED, visibleMirror, visiblePages } from "./acl.js";
import { stateDir } from "./audit-log.js";
import { addressKey, type MirrorPage, redactHiddenLinks, redactMirror, servedMirror, stillOwned } from "./mirror-view.js";
import { changedSinceVerified } from "./changed-since.js";
import { checkedAgainst } from "./checked-against.js";
import { CODEOWNERS_LOCATIONS, resolveTeamOwner } from "./codeowners.js";
import { openingView, type Sort, type View, viewOf } from "./collection-view.js";
import { commentContext, pagesNamed } from "./comment-names.js";
import { FOLLOWED_DIR, type FollowedFile, type FollowedView, marked, noMarks, parseFollowed, serializeFollowed, viewFollowed } from "./followed.js";
import { EFFORT, findWords, searched, touches, type Words, WORDS_MAX, wordsAt } from "./comment-words.js";
import { costOf, type ForYou, forYou, RESOLVED_FOR_MS } from "./for-you.js";
import { authorOf, applyComment, COMMENT_MAX, type CommentChange, type CommentContext, CommentError, commentReader, COMMENTS_BRANCH, type CommentsFile, type CommentsView, noComments, openProblems, parseComments, REPORT_MAX, serializeComments, openTo, type StoredComment, viewComments } from "./comments.js";
import { CommentStore, LOCAL_DIR as LOCAL_COMMENTS, LocalCommentsRefusal } from "./comment-store.js";
import { perCall, thisCall } from "./call-identity.js";
import { CONFIG_PATH, type Config, loadConfig, parseConfig } from "./config.js";
import { githubHost } from "./url.js";
import { formatDate, parseDuration, subtractDuration, utcToday } from "./duration.js";
import { type PageStatus, pageStatus, reasonForGuest } from "./gate.js";
import { polishChanges, polishSummary } from "./polish.js";
import { replacedBy } from "./superseded.js";
import { CHANGED_NOTE, LONG_NOTES, MIRRORED_NOTE, NOT_CITABLE_NOTE, PENDING_NOTE, readNote, SAID_NOTES, SAID_OTHERS_NOTE, SIMILAR_NOTES, SUPERSEDED_NOTE } from "./mcp/text.js";
import { DRAFT_NUMBERS, draftSlug, flatIndex, numbered } from "./draft-name.js";
import { addTakenOnGitHub, idHeldOnDisk, isTaken, NameTaken, takenInRepo } from "./draft-taken.js";
import { asLine, choicesOf, type Collection, collectionAt, compareValues, defOf, type FieldDef, type FieldValue, couldName, isValue, MAX_OPTION, MAX_TEXT, textsOf, valueOf, type Written, writtenAs, type WrittenFields } from "./page-fields.js";
import { ANYONE, pageTemplates } from "./page-templates.js";
import { textFor } from "./page-text.js";
import { fromRoot, inFull } from "./from-root.js";
import { buildNewPage, NEW_PAGE_PREFIX, newPagePath, type NewPageProblem, type NewPageType, slugify } from "./new-page.js";
import { type Policy, toolRefusal } from "./policy.js";
import { CHANGED_WITHIN, type ChangedWithin, toolSpec, WRITE_TOOLS } from "./tool-registry.js";
import { assetsDir, attachmentFile, attachmentOwner, type AttachmentType, ownsAttachment, besidePages, checkAttachment, MAX_ATTACHMENT_BYTES, MAX_ATTACHMENTS, MAX_ATTACHMENTS_TOTAL, MIME, readAttachment, servableSize, sniff, typeOfPath } from "./attachments.js";
import { BlobTooLargeError, decodeContent, type GitHubClient, GitHubError, type GitTreeEntry, type PullDetail, type PullFile, type PullListed } from "./github.js";
import { checkFolder, type FolderMove, MAX_MOVE_FILES, type MoveProblem, type MovesOf, MoveStopped, ownerLines, planFolderMove } from "./move-folder.js";
import { checkDestination, linkingPages, linksTo, planMoves, rewriteLinks, type Rewrite, writeSegment } from "./move.js";
import { linkReader, originOf } from "./link-reader.js";
import { localSources } from "./clone-source.js";
import { isRecord, mayName, namedInFull } from "./naming.js";
import { EXTERNAL, linkPath, pageLinks } from "./links.js";
import { relatedPages } from "./related.js";
import { PageWords, type Replaced, replacedValues, type StillSaid, stillSaid } from "./said-elsewhere.js";
import { extractHeadings, extractLinks, folderIndex, isPage, knowledgeOf, loadRepo, type Page, pagesStamp, parsePage, type Repo, resolveLink, served, servedCopy } from "./repo.js";
import { COPIES_DIR, copiesStamp, copyBlobs, copyNow } from "./verified-copies.js";
import { ACL_INTERNAL, CODE_NAMES_NO_FILE, isAt, MAX_SUPERSEDES, PAGE_TYPES, type PageType, parseSourceFiles, parseSources, sameSource, type Source, type SourceFile, type SourceFileGiven, truthProblem } from "./schema.js";
import { frontmatterSpan, splitFrontmatter, writtenFields } from "./frontmatter.js";
import { hiddenWords, shownIn } from "./own-words.js";
import { type Hit, marksFor, marksIn, namesAsWords, pageSections, parseQuery, type PeopleMatch, plainText, SearchIndex, snippet, snippetAround } from "./search.js";
import { changedOf, type ChangedSource, checkSources, codeSpan, type NamedSource, nameSources, type NotNamed, type Pin, type PinChange, type PinLeft, resolvePins, shownSources, SOURCE_REASONS, SourceCache, type SourceOptions, type SourceReads, type SourceReport, sourcesClient, type SourceText, sourceWait } from "./sources.js";
import { waiting } from "./waiting.js";
import { type LengthChange, lengthChange, onlyGrew, saidLength, shownWords } from "./length.js";
import { LONG_PAGE, saidWords } from "./words.js";
import { coAuthor, COMMENTS_A_MINUTE, type TeamWrites, withCredit } from "./team/writes.js";
import { RepoChanged } from "./errors.js";
import { foldersOf, labelCounts } from "./filters.js";
import { type GoneFile, goneFiles, goneNamed, latin1 } from "./freshness.js";
import { changeUrl, sinceVerified } from "./since-verified.js";
import type { InvalidPage } from "./repo.js";
import { GIT, type GitRunner } from "./git.js";
import { changedPaths, checkoutOf, datesOr, type FileCommit, fileLog, knowledgePrefix, listTree, noHistory, overlayAt, pageDates, readBlobs, replacedIn, versionOf } from "./history.js";
import { folderWrite, historyGit, LockBusy, OUTSIDE, oversizedIn, StoreError } from "./store.js";
import { titleLine } from "./title-line.js";
import { readRegular } from "./regular-file.js";
import { listChanged, listStale, type StaleEntry } from "./stale.js";
import { mayHoldTask, openTasks, type OpenTask } from "./tasks.js";
import { type DeadLink, deadLinks } from "./dead-links.js";
import { PIN_CHANGED, type Rewritten, verified } from "./verify-pages.js";
import {
  applyEdits,
  assertProtectedFieldsUnchanged,
  checkFields,
  DOCSWORTH_BRANCH,
  type Edit,
  EMPTY_CHANGE,
  type FieldChanges,
  type FieldsGiven,
  type FileChange,
  checkPageFields,
  fitFields,
  gitBlobSha,
  isDraftBranch,
  isOneLine,
  isProposeBranch,
  NOT_NAMED,
  PrUpdateError,
  recordsAreDefault,
  recordVerification,
  writeBranchFile,
  replaceBody,
  setFields,
  setPageFields,
  setSources,
  setSupersedes,
  TREE_DIFFERS,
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
/** The most files a Docsworth PR of `kind` changes, as check_pr and the lists of open PRs hold it to. */
const filesBound = (kind: CheckPrResult["kind"]) => (kind === "move" ? MAX_MOVE_FILES : MAX_PR_FILES);
/** A PR's files, or null where it has more than its kind's bound: GitHub gives 100 a page, and says whether there are others. */
async function boundedFiles(gh: GitHubClient, repoSlug: string, n: number, kind: CheckPrResult["kind"]): Promise<PullFile[] | null> {
  const bound = filesBound(kind);
  const { files, more } = await gh.listPullFiles(repoSlug, n, Math.min(bound + 1, 100));
  return more || files.length > bound ? null : files;
}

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
 * the base can change them without touching the head. Null for a PR with more than its kind's bound of
 * files, which isn't Docsworth's. Kept to the last PR_FILES_KEPT read.
 */
const prFiles = new Map<string, readonly PullFile[] | null>();
const PR_FILES_KEPT = 500;
/**
 * The pages open PRs add, by repo, path and blob, which never changes: each as its head has it, less its
 * text, which no list needs; null for one that's no page, or over the size of one. The overview asks of
 * everyone's PRs each time it's opened. Kept to the most that 100 PRs of 20 files can add.
 */
const addedPages = new Map<string, Page | null>();
const ADDED_KEPT = 2000;
/** The longest frontmatter kept: anyone with push can write one, and this outlives their PR. */
const ADDED_FIELDS_MAX = 8 * 1024;
/** For tests: start each with nothing read, since PR numbers and commits repeat between fakes. */
export function forgetPrFiles(): void {
  prFiles.clear();
  addedPages.clear();
}
/** `each` of `xs`, in order, eight at a time: what GitHub is asked at once. */
async function inEights<T, R>(xs: readonly T[], each: (x: T) => Promise<R>): Promise<R[]> {
  const done: R[] = [];
  for (let i = 0; i < xs.length; i += 8) done.push(...(await Promise.all(xs.slice(i, i + 8).map(each))));
  return done;
}

/** An open PR of Docsworth's shape, and its files: null for more than its kind's bound. */
interface OurPull {
  pr: PullListed;
  kind: CheckPrResult["kind"];
  files: readonly PullFile[] | null;
}
/** Why no open PR can be listed where there's no GitHub to ask. */
const NO_PULLS = "open pull requests need github.repo in .knowledge/config.yaml and a GitHub token";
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
  kind: "propose" | "verify" | "draft" | "move";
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
/** Whether each line of `text` that holds the placeholder is a line of `from`, no more often than there. */
function keepsPlaceholders(text: string, from: string): boolean {
  const holding = (t: string) => t.split(/\r?\n/).filter((line) => line.includes(RESTRICTED));
  const left = holding(from);
  return holding(text).every((line) => {
    const at = left.indexOf(line);
    return at >= 0 && left.splice(at, 1).length > 0;
  });
}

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

/** Of a page's destinations, as CommonMark reads them, the paths: no other site's, no fragment alone. */
const pagePaths = (dests: readonly string[]): string[] => dests.filter((d) => d && !EXTERNAL.test(d)).map(linkPath);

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

type LinkProblem = Extract<MoveProblem, { link: unknown }>;
/** A link a move refused, as page text: redaction then says how its reader sees it, and whose page it names. */
const linkProbe = (r: Extract<Rewrite, { refused: unknown }>) => `[x](<${r.refused.dest.replace(/[<>\n]/g, "")}>)`;

/**
 * Whether `file`, the default branch's, is version `read` of the page: byte for byte, or as git's
 * `autocrlf` (Git for Windows' default) checks out that same file, LF as CRLF. A page read from such
 * a checkout is never the branch's bytes, so without this its verify could never be made.
 */
const isVersion = (file: { text: string; sha: string }, read: string | undefined): boolean =>
  read !== undefined && (file.sha === read || (!file.text.includes("\r") && gitBlobSha(Buffer.from(file.text.replace(/\n/g, "\r\n"), "utf8")) === read));

/** The text a verify covers: the version the caller sent, or, sending none, the one their session was last given (none, if it never was). */
type TextRead = { version: string } | { given: string | undefined };

/** Local mode has no pull requests to add a change to. */
const NO_PRS = "there are no pull requests in local mode";
/** Nor a GitHub repository, whose readers' access says which files a page may name. */
const NO_FILES_HERE = "`sources` names files in GitHub repositories, and this knowledge base is a folder with none of its own: leave it out";

/** `frontmatter.sources` as it will be written: each file to add at its commit, and the page's date they were looked up by. */
interface FilesFound {
  add: NamedSource[];
  remove: SourceFile[];
  /** `last_verified` in the page's file on the default branch, as it was read. */
  fileDate: string;
  /** The day the page was last verified, by its file or a record: the versions named are that day's. Null for a draft, which never was. */
  day: string | null;
}
/** What a write named, for its PR and its answer: `add` those the page didn't name already. */
type FilesNamed = Pick<FilesFound, "add" | "remove" | "day">;

const NAMED_ISNT_CHECKED = "Naming a file doesn't check the page against it: verifying the page does.";

/** The answer's part on the files a write named, or nothing where it named none. */
const namedAnswer = (n: FilesNamed | undefined) =>
  !n || !(n.add.length || n.remove.length)
    ? {}
    : {
        sources: {
          named: n.add.map(({ repo, path, commit, folder, stood, change }) => ({ repo, path, commit, ...(folder ? { folder } : {}), ...(change.state === "changed" ? { changed_since: change.compare_url } : {}), ...(n.day && !stood ? { newest: true as const } : {}) })),
          ...(n.remove.length ? { removed: n.remove } : {}),
          note: `${n.add.some((a) => a.change.state === "changed") ? `\`changed_since\` shows what changed in a file since the page was last verified (${n.day}): tell the user, since the page may be out of date. ` : ""}${n.day && n.add.some((a) => !a.stood) ? `One marked \`newest\` is named as it is now: GitHub doesn't have it as it stood then (${n.day}), so a change since isn't known. ` : ""}${n.add.length ? NAMED_ISNT_CHECKED : ""}`.trim() || undefined,
        },
      };

/** The same for a new page: one opened verified was checked against its files, so that it wasn't isn't said. */
const draftNamed = (n: FilesNamed | undefined, verified: boolean) => {
  const { sources } = namedAnswer(n);
  return sources ? { sources: { named: sources.named, ...(verified ? {} : { note: sources.note }) } } : {};
};

/** And the PR's: repositories and paths as code spans, which render nothing but their text. */
const namedLines = (n: FilesNamed | undefined): string[] =>
  !n || !(n.add.length || n.remove.length)
    ? []
    : [
        "",
        "**Files it describes:**",
        "",
        ...n.add.map((a) => {
          const which = a.stood ? `as it stood when the page was last verified, on ${n.day}` : n.day ? `its newest version: GitHub doesn't have it as it stood when the page was last verified, on ${n.day}, so a change since isn't known` : "its newest version";
          return `- Names ${codeSpan(a.path)} in ${codeSpan(a.repo)} at \`${a.commit.slice(0, 7)}\`, ${which}.${a.change.state === "unchanged" ? "" : changeNote(a).replace("in between", "since")}`;
        }),
        ...n.remove.map((r) => `- No longer names ${codeSpan(r.path)} in ${codeSpan(r.repo)}.`),
        ...(n.add.length ? ["", NAMED_ISNT_CHECKED] : []),
      ];

/** Did the draft rule make this write a canonical page's change that waits: canonical before, a draft after? */
const keepsVerified = (before: string, after: string) => statusOf(before) === "canonical" && statusOf(after) === "draft";

/** What a write that kept a page's verified copy says (local mode): who makes the change cited, and whether the verified version, `verified`, is cited meanwhile. */
const waitingNote = (page: Pick<Page, "id" | "path" | "owner_team">, verified: Pick<PageStatus, "gate_reason">) =>
  `\`${page.id}\` is a draft until a person on its owning team (${page.owner_team}) verifies this change, in the web app or with \`docsworth verify ${pathArg(page.path)}\`; until then agents ${
    verified.gate_reason === undefined ? "are answered from its last verified version, which stays citable" : `cite neither the change nor its last verified version (${verified.gate_reason})`
  }.`;

/** The start of a refusal of an agent's change to a page where one waits already (local mode); `read` says so too, as `pending`. */
const changeWaits = (page: Pick<Page, "id">) => `\`${page.id}\` has a change waiting for its owning team to verify`;
const CHANGE_WITHHELD = "this knowledge base's policy (`include_stale: denied`) keeps it from agents";

/** A page's own `last_verified` as its text says it, or undefined. */
const dateOf = (text: string): unknown => splitFrontmatter(text, { quiet: true }).data?.last_verified;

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
  if (err instanceof WriteError && err.message === TREE_DIFFERS) throw new ToolError("unavailable", TREE_DIFFERS);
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
type OwnDraftPr = { number: number; url: string; branch: string; head: string; pages: Page[] };
type PrAnswer = { pr_url: string; pr_number: number; branch: string; note?: string; applied?: undefined; history?: undefined };
type AppliedAnswer = { applied: true; status: string | null; history: string | null; pr_url?: undefined; pr_number?: undefined; branch?: undefined; note?: undefined };

/** A pull request's answer, as the write tools have always given it, with a note where there's one. */
const prAnswer = (landed: Landed): PrAnswer => {
  if (landed.kind !== "pr") throw new Error("a pull request was expected");
  return { pr_url: landed.url, pr_number: landed.number, branch: landed.branch, ...(landed.note ? { note: landed.note } : {}) };
};

/** What an answer says beside its fields, as one text; nothing where there's nothing to say. */
const noted = (...notes: (string | false | null | undefined)[]): { note?: string } => {
  const said = notes.filter((n): n is string => Boolean(n));
  return said.length ? { note: said.map((n, i) => (i < said.length - 1 ? n.replace(/\.?$/, ".") : n)).join(" ") } : {};
};

/** Of a move that takes a page out of its collection. */
const FIELDS_LEFT = "Nothing shows the fields in `fields_unshown` where the page is now: it keeps them, but isn't in a collection that has them";

const hashOf = (text: string) => createHash("sha256").update(text).digest("base64");

const textOf = (file: string) => file.slice(frontmatterSpan(file)?.bodyStart ?? 0);
/** How long a change from file `before` to `after` leaves the page's text. */
const lengthOf = (before: string, after: string) => lengthChange(textOf(before), textOf(after));
/** That, for a pull request's reviewers: green lines alone don't say that a page doubled and nothing went. */
const lengthLines = (length: LengthChange | null): string[] => (length ? ["", `**Length:** ${saidLength(length)}`] : []);
/** For an agent whose change only added to a page (`askToCut`). */
const ONLY_GREW = "This made the page much longer and took almost nothing out: look for what the new text repeats or replaces on the page, and propose taking that out";

/** The folder's answer (R8): the status the page has after the write, and the history's commit, if it keeps one. */
const appliedAnswer = (landed: Landed, status: string | null): AppliedAnswer => {
  if (landed.kind !== "applied") throw new Error("a folder's write was expected");
  return { applied: true, status, history: landed.history };
};

/** Who a write is by, and GitHub as they reach it: null in local mode. */
interface Writer {
  who: Identity;
  gh: GitHubClient | null;
  repoSlug: string | null;
}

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
  get(within?: number): Promise<Identity>;
  fresh(): Promise<Identity>;
  readonly github: GitHubClient | null;
  /** The caller as last settled, asking nothing; null where they aren't. */
  known?(): Identity | null;
  /** The server is done with it. */
  close?(): void;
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
  /** GitHub mode: citable, and its text changed since `last_verified`; its owners clear it by verifying it. Never with `pending`. */
  changed_since_verified?: true;
}

/**
 * A repo page as `read` shows it. `content` is there only for a citable page, or when the
 * caller asked with `include_stale` and the policy allows it; otherwise `note` says why it isn't.
 */
export interface ReadPage extends PageSummary {
  review_every: string;
  acl: string;
  supersedes: string[];
  /** The other way round, for agents: the pages that replace this one, of those the caller can see. Absent when there are none. */
  superseded_by?: string[];
  /** For agents, of a citable page: files it names in `sources` aren't what they were at their pins. */
  source_changed?: true;
  /** With it, which: each file, its pin, and how it changed. Only those it may be told of (`sourceState`). */
  changed_sources?: ChangedFile[];
  /** For agents, of a citable page: one it names couldn't be checked, whether or not another is known to have changed. */
  source_unchecked?: true;
  /** For agents, of a citable page that says where its truth lives. */
  source_of_truth?: TruthSaid;
  /** For agents: how many reports of a problem with the page are open, and the day of the first (`openProblems`). Never what they say. */
  problem_reported?: { count: number; since: string };
  /** For agents: comments couldn't be read, so whether one reports a problem with the page isn't known. Not that it has any. */
  problem_unchecked?: true;
  /** For agents, with `content`: files the page names that its repository no longer has, the longest gone first; `removed` is null where git can't say when. Absent where git found none, and where it couldn't look. */
  names_gone?: Pick<GoneFile, "path" | "removed">[];
  /** With it, past GONE_SHOWN: how many more there are. */
  names_gone_others?: number;
  applies_to: string[];
  /** With `content`, where the page is in a collection and says any: its fields by name, as the caller may see them. */
  fields?: Record<string, FieldValue>;
  /** With it, those whose value isn't what the collection says it must be: each is as it's written. */
  invalid_fields?: string[];
  flags: string[];
  gate_reason?: string;
  content?: string;
  /** A page answered from its verified copy (`pending`), with `include_stale`: the file's text, the change that waits, never citable. */
  draft_content?: string;
  /** Beside it, where the change sets any: the fields `propose_edit`'s `frontmatter` sets, as the file has them. Never citable either. */
  draft_frontmatter?: WaitingFields;
  note?: string;
}

/** The fields a change that waits sets, but `status`, which is `draft` on every such page; `description` is null where it removes it. */
export type WaitingFields = Omit<FieldChanges, "status" | "sources" | "supersedes" | "fields"> & { fields?: Record<string, FieldValue | null> };

/** Where a page says its truth lives, as an agent is told. `files`: those it may be told of (`sourceState`); no `url` where it names a page they can't see. */
export type TruthSaid = { where: "page" } | { where: "code"; files?: SourceFile[] } | { where: "elsewhere"; url?: string };

export interface SearchResult extends PageSummary {
  snippet: string;
  score: number;
  /** Present only with include_stale: why this page is not citable. */
  gate?: string;
  /** As `read`'s. */
  superseded_by?: string[];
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
  /** As `read`'s. `search` gives it, not `ui_search`. */
  superseded_by?: string[];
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
 *
 * macOS and Windows watch a folder and all under it themselves. Elsewhere Node does it by watching
 * each file, and never looks again at a path it has met: a page once replaced, as Docsworth saves
 * one and git writes one, was never reported again, its removal included (Node 20 and 22,
 * 2027-01-02). So there each folder is watched, which reports all that happens in it, and when one
 * may have come or gone they're all looked for again, the folders `walkMarkdown` goes into. The new
 * watches start before the old ones close, so nothing between is missed. What was put in a folder
 * before its watch began is covered by one more report.
 */
const WATCHER = `
const { parentPort, workerData: root } = require("node:worker_threads");
const { readdirSync, watch } = require("node:fs");
const { basename, join } = require("node:path");
const report = () => parentPort.postMessage(null);
let watches = [];
let known = null;
let due = null;
function look() {
  due = null;
  const before = watches;
  const was = known;
  watches = [];
  known = new Set();
  const visit = (dir) => {
    let entries;
    try {
      watches.push(watch(dir, (event, name) => {
        report();
        if (event !== "rename") return;
        // A folder of that name may be gone, and another there by the next look. Each is told of by the
        // one above it, and the root by itself (a folder once moved says its own name as it was before).
        known.delete(join(dir, name ?? ""));
        if (name === basename(dir)) known.delete(dir);
        due ??= setTimeout(look, 20);
      }));
      entries = readdirSync(dir, { withFileTypes: true });
    } catch (e) {
      if (dir !== root && (e.code === "ENOENT" || e.code === "ENOTDIR")) return; // gone since it was listed
      throw e; // the root gone, or no watch to be had: the loader tries again later
    }
    known.add(dir);
    for (const e of entries) if (e.isDirectory() && !e.name.startsWith(".")) visit(join(dir, e.name));
  };
  visit(root);
  for (const w of before) w.close();
  if (was && [...known].some((dir) => !was.has(dir))) report();
}
if (process.platform === "darwin" || process.platform === "win32") watch(root, { recursive: true }, report);
else look();
`;

/** How many recently changed pages the overview lists. */
export const RECENT_SHOWN = 10;
/** How many related pages ui_related gives. */
export const RELATED_SHOWN = 5;
/** How many of the files a page's text names ui_links_out looks for: each is a walk of the disk. */
export const ATTACHMENTS_LISTED = 100;
/** The most commits of a page `ui_history` lists, and the window a `commit` must be in. */
export const HISTORY_WINDOW = 100;
/** How many of a page's versions `ui_history` reads at a time. */
const HISTORY_BATCH = 8;
/** Past this many pages changed between a commit and today, a version from it isn't shown. */
export const HISTORY_OVERLAY_MAX = 500;
/** How many merges that changed a page themselves ui_byline looks behind for who made the change: each is a read of its own. */
export const MERGES_READ = 10;
/** GitHub requests one look at a page's sources may make, retries included. */
export const UI_SOURCE_BUDGET = 200;
/** And one look at all of a person's teams' pages, for the overview. What it reads is kept (SOURCE_CACHES), so the next asks for little. */
const UI_CHANGES_BUDGET = 600;
/** The longest an agent's `read` waits to hear whether a page's sources changed. */
export const SOURCE_WAIT_MS = 5000;
/** The longest it waits to hear which files the page names are gone. */
export const GONE_WAIT_MS = 1000;
/** How many of those it names. */
export const GONE_SHOWN = 5;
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
function sourceCacheFor(key: string, ttl?: number): SourceCache {
  let cache = SOURCE_CACHES.get(key);
  if (!cache) {
    SOURCE_CACHES.set(key, (cache = new SourceCache(undefined, ttl)));
    while (SOURCE_CACHES.size > SOURCE_CACHES_KEPT) SOURCE_CACHES.delete(SOURCE_CACHES.keys().next().value!);
  }
  return cache;
}

const namesSources = (p: Page) => Boolean(p.sources?.length || p.sourcesProblem);
/** What a page's `sources` holds, as one value: where two versions of it have the same, what was found of one's stands for the other's. */
const pinsOf = (p: Page) => JSON.stringify([p.sourcesProblem ?? null, (p.sources ?? []).map((x) => [x.repo, x.path, x.commit])]);

/** A page's source that changed, as an agent is told of it. */
type ChangedFile = Source & Pick<ChangedSource, "folder" | "change">;
/** What an agent is told of a page's sources; nothing where `changed` is empty and `unchecked` false. */
interface SourcesSaid {
  /** Each file they may be told of, changed or not. */
  files: (SourceFile & { folder?: true })[];
  changed: ChangedFile[];
  unchecked: boolean;
}

const NO_SOURCES_READ = "reading sources needs GitHub mode, github.repo in .knowledge/config.yaml, and a token";

/** What a reader may be told of a source: its repository and path only once it's confirmed as one a page may name. */
function sourceState(s: SourceReport) {
  const o = s.outcome;
  if (!s.confirmed) return { state: "unchecked" as const, reason: o.state === "unchecked" ? o.reason : SOURCE_REASONS.unconfirmed };
  const named = { repo: s.repo, path: s.path, commit: s.commit.slice(0, 7), ...(s.folder ? { folder: s.folder } : {}) };
  if (o.state === "changed") return { ...named, state: o.state, change: o.change, compare_url: o.compare_url, file_url: o.file_url, ...s.text };
  if (o.state === "unchecked") return { ...named, state: o.state, reason: o.reason };
  return { ...named, state: o.state };
}

/** Forgets every caller's kept source reads (tests: fake repositories reuse their commit ids). */
export function resetSourceCaches(): void {
  SOURCE_CACHES.clear();
}

/** A page `draft_page` names as close to the new one. */
export interface SimilarPage {
  id: string;
  title: string;
  owner_team: string;
  status: Page["status"];
  citable: boolean;
}
/** A page this session drafted: its file as the session last left it, by hash, and the line `draft_page` put above its text. */
interface Drafted {
  hash: string;
  lead: string;
}
/** A draft's text as its file holds it: what was given, under `lead`. */
const draftBody = (lead: string, given: string) => `${lead}${given.replace(/\s*$/, "")}\n`;
function checkDraftBody(body: string | undefined): void {
  if (!body?.trim()) throw new ToolError("invalid", "`body` is empty");
  if (body.length > DRAFT_MAX_CHARS) throw new ToolError("invalid", `\`body\` is over ${DRAFT_MAX_CHARS / 1024} KB`);
}

/** The pages close to a new one: those its PR lists, and those the answer names. */
interface Similar {
  listed: Page[];
  named: SimilarPage[];
}
/**
 * How many pages `draft_page` names, how alike one must be (SearchIndex.similar, 0 to 2.5), and how near the closest.
 * Measured on three real page sets, 473 pages, with drafts written without seeing them.
 */
const SIMILAR_PAGES = 3;
const SIMILAR_LEAST = 0.25;
const SIMILAR_NEAR = 0.6;

/** How many of the longest pages the overview lists, and how many it reads to find them. */
const LONG_SHOWN = 10;
const LONG_READ = 30;
const byWords = (a: { page: Page; words: number }, b: { page: Page; words: number }) => b.words - a.words || a.page.path.localeCompare(b.page.path);

/** Those that a change leaves, for one reader: what they may be told of. */
type Elsewhere = (who: Identity) => StillSaid<Page>[];
/** One, as propose_edit's answer names it. */
export interface SaidIn {
  id: string;
  title: string;
  /** Where it isn't, `read` gives its text only with `include_stale`. */
  citable: boolean;
  snippet: string;
}
/** How many of them an answer and a PR name. */
const SAID_SHOWN = 5;

/** The PR's part on them, for anyone who can read it. The value and the pages as code: page text here would render. */
const saidLines = (said: readonly StillSaid<Page>[]): string[] =>
  !said.length
    ? []
    : [
        "",
        `**The old value is still on other pages, as they are now:** ${said.slice(0, SAID_SHOWN).map((s) => `${codeSpan(s.value)} on ${codeSpan(s.page.id)} (${codeSpan(s.page.path)})`).join(", ")}${said.length > SAID_SHOWN ? `, and ${said.length - SAID_SHOWN} more` : ""}. Where it's the same thing, change it there too.`,
      ];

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
/** `ui_comment`'s arguments. */
interface CommentArgs {
  id: string;
  action: CommentChange["action"];
  text?: string;
  reply_to?: string;
  comment?: string;
  seen?: string;
  on?: Words & { version: string };
  problem?: boolean;
}
/** One change made to a page's comments, as they are when it's asked: null for a file that can't be read, which it refuses. */
type ApplyComment = (file: CommentsFile | null) => ReturnType<typeof applyComment>;
/** Ends a write whose comment is there already. */
class AlreadyThere extends Error {}

/**
 * Who sees what: repo access and teams, as `canSee` reads them (as given, not lowercased), so
 * two identities with the same key see the same pages and can share what's cached for one.
 */
/** What one list over every page's comments reads of them, in characters, each comment at least OPEN_COMMENT_WORK of them: on 3,000 pages, about 0.5 s of CPU the first time with a short comment on each, and 3 s with nothing but links in long ones, on a busy machine. The page it's spent on is read whole. */
const OPEN_COMMENTS_WORK = 512 * 1024;
/**
 * The most page text, in characters, one `ui_tasks` or `ui_dead_links` call redacts that it hasn't before (about half
 * a second: 0.05 to 0.2 s a megabyte, by how many pages the reader can't see). Everyone this
 * process serves waits while it does.
 */
export const TASKS_WORK = 2 * 1024 * 1024;
/** Tasks `ui_tasks` gives of one page; it says how many there are. */
export const TASKS_A_PAGE = 3;
/** Places `ui_dead_links` gives of one page; it says how many there are. */
export const LINKS_A_PAGE = 3;
/** Rows a list of the overview's gives without a `limit`. */
const LIST_SHOWN = 20;
/** Pages `ui_folder` gives without a `limit`. */
export const FOLDER_SHOWN = 200;
/** How many cards of each group a board gives, and the most values of a field that are offered to filter by. */
export const BOARD_SHOWN = 50;
const VALUES_OFFERED = 100;
const OPEN_COMMENT_WORK = 500;

/** How many words that could be an address or a path a search reads as one: a pasted alert has a few. */
const ADDRESS_WORDS = 20;

/** The most pages a search puts first for a file's path in it: those whose text names it are redacted to be read. */
const DESCRIBING_MOST = 25;
/** The most pages it parses to find them. */
const PARSED_MOST = 100;

/** The words of a search that could be an address or a path: the whole query, then what stands between spaces, quotes and brackets: `runbook_url="https://…"`, `(see runbooks/deploy.md).` */
const addressWords = (query: string) => [query.trim(), ...query.split(/[\s"'`<>()[\]{},;=|]+/).map((w) => w.replace(/[.:!?]$/, ""))];

/** The first `most` of `hits`, and before them the pages at `named`, whether or not their words match: beside them, so they take no other's place. None that `accept` refuses. */
function namedFirst(hits: Hit[], named: Iterable<number>, accept: (index: number) => boolean, most = Infinity): Hit[] {
  const first = new Map([...named].filter(accept).map((index) => [index, { index, score: 0 }]));
  for (const h of first.size ? hits : []) if (first.has(h.index)) first.set(h.index, h);
  return [...first.values(), ...hits.filter((h) => !first.has(h.index)).slice(0, most)];
}

const audience = (who: Identity) => `${who.repoAccess}|${[...who.teams].sort().join(",")}`;

/**
 * Readers of `page`, who see it as `who` does but for `teams`, all that hide something in the texts compared:
 * on none of them, on one, on two, and on all but one (nothing is hidden from who's on all). Whichever teams `who` is on: they may have
 * left one since they were shown its words. A link shows to whoever is on its team, and a line that names
 * two teams' pages to whoever is on both, so a word shown to anyone anew is shown to one of these: to be
 * missed, a line must name the pages of three teams, of five or more.
 */
function readersOf(page: Pick<Page, "acl">, who: Identity, teams: Iterable<string>): Identity[] {
  const { commentTeams: _, ...rest } = who;
  const own = page.acl.toLowerCase();
  const all = [...new Set([...teams].map((t) => t.toLowerCase()))].filter((t) => t !== own).sort();
  const sets = [[], ...all.map((t) => [t]), ...all.flatMap((t, i) => all.slice(i + 1).map((u) => [t, u])), ...all.map((t) => all.filter((x) => x !== t))];
  return [...new Map(sets.map((on) => [on.join(), on])).values()].map((on) => ({ ...rest, teams: new Set(own === ACL_INTERNAL ? on : [own, ...on]) }));
}

/** Every string in `v`, however deep. */
function stringsIn(v: unknown, seen = new Set<object>()): string[] {
  if (typeof v === "string") return [v];
  if (!v || typeof v !== "object" || seen.has(v)) return [];
  seen.add(v);
  return Object.values(v).flatMap((x) => stringsIn(x, seen));
}

/** What a page shows: `texts`, each redacted alone; `ids`, by whether a reader can see their pages; the rest `raw`, as written. */
interface Shown {
  texts: readonly string[];
  ids: readonly string[];
  raw: readonly string[];
}
/** `collected`: whether the page is in a collection, which shows its `fields`, each redacted as its text is. */
function textsIn(file: string, collected: boolean): Shown {
  const { data, body } = splitFrontmatter(file, { quiet: true });
  if (!data) return { texts: [file], ids: [], raw: [] };
  // A link in `source_of_truth` is as much its author's text as the description is.
  const { title, description, source_of_truth, supersedes, fields, ...raw } = data;
  // One that can't be read isn't shown, and is held as what is.
  const its = collected ? writtenFields(file, data).fields : undefined;
  return { texts: [body, ...stringsIn([title, description, source_of_truth]), ...fieldTexts(its)], ids: stringsIn(supersedes), raw: stringsIn(its ? raw : { ...raw, fields }) };
}
/** Each text of a page's `fields`, as `fieldsAs` reads them. */
const fieldTexts = (fields: Page["fields"] = {}): string[] => Object.values(fields).flatMap((w) => (Array.isArray(w) ? [...(w as string[]), w.join(", ")] : textsOf(w)));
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
  /** People's index for a guest: of the pages they can see alone, made by the first search of one. All guests see the same. */
  guestIndex: Pick<SearchIndex, "match"> | null;
  /** Each page's text as someone on no team is shown it. The page's own string where that's all of it. */
  readonly openBodies: ReadonlyMap<Page, string>;
  /** By audience (`internal`, a team), what has each word among its pages that an old value is looked for on: made of `openBodies` by the first look of someone who can see them. */
  readonly openWords: Map<string, PageWords<Page>>;
  /** Agents' index: each page as `served` gives it (a draft's verified copy); `index` itself when no copy is served. */
  readonly agentIndex: SearchIndex;
  readonly mirror: MirrorPage[];
  /** Keyed by audience (repo access and teams), so services with any identity can share it. */
  readonly mirrorViews: Map<string, MirrorView>;
  /** Each page's title as an audience is shown it, by the same key: a listing names them all. */
  readonly titles: Map<string, WeakMap<Page, string>>;
  /** The teams each page's title names where an audience is shown it (`teamsNamed`), by the same key. */
  readonly titleTeams: Map<string, WeakMap<Page, string[]>>;
  /** Each page's open tasks as an audience is shown them, by the same key: `ui_tasks` reads so much text a call, and goes on from here. */
  readonly tasks: Kept<OpenTask>;
  /** The same for the links that lead to no page they can see (`ui_dead_links`). */
  readonly deadLinks: Kept<DeadLink>;
  /** How many words each page has that the overview counted, by `openBodies`. */
  readonly lengths: Map<Page, number>;
  /** The collections an audience is told of (`collectionsFor`), and each page's fields as it's shown them (`fieldsShown`), by the same key. */
  readonly collections: Map<string, readonly Told[]>;
  readonly fields: Map<string, WeakMap<Page, FieldsShown>>;
  /** What reads an address in a search, by the same key: over the pages that audience can see. */
  readonly addresses: Map<string, ReturnType<typeof linkReader>>;
  /** The repository `origin` names, for those readers: git is asked once a load, and only for an address on GitHub (local mode). */
  readonly origin: ReturnType<typeof originOf>;
  /** Whether a template's text reads the same to everyone, by its hash: at their limits, redacting 50 takes about a second. */
  readonly openTexts: Map<string, boolean>;
  /** What redaction makes of each comments file's texts, by audience. By the file, so one replaced is let go: anyone with push can replace them for ever. */
  readonly commentTexts: WeakMap<CommentsFile, Map<string, CommentContext>>;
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

/** A collection someone is told of, and the teams that doing so tells of: none where a page for everyone is in its folder. */
interface Told {
  readonly collection: Collection;
  readonly teams: readonly string[];
}
/** A field of a page as someone is shown it. */
interface FieldShown {
  readonly def: FieldDef;
  /** Its value, or, of one that doesn't fit, what's written (`invalid`). */
  readonly value: FieldValue;
  readonly invalid: boolean;
  /** Redaction changed it: it names a page they can't see. */
  readonly redacted: boolean;
}
interface FieldsShown {
  /** The collection the page is in; none has it where this is absent. */
  readonly collection?: Collection;
  /** Those it says anything of, in the collection's order. */
  readonly fields: readonly FieldShown[];
  /** The texts among them that name a team's page, each as written and as shown. */
  readonly naming: readonly (readonly [text: string, shown: string])[];
  readonly teams: readonly string[];
}
const NO_FIELDS: FieldsShown = { fields: [], naming: [], teams: [] };

/** A page's open tasks as one audience is shown them, and the teams whose pages the page names to it. */
/** What a page's text holds of one kind (its open tasks, its dead links), its headings, and the teams reading it would taint with. */
interface Found<T> {
  readonly items: readonly T[];
  readonly headings: readonly string[];
  readonly levels: readonly number[];
  readonly teams: readonly string[];
}
/** By audience, then page. */
type Kept<T> = Map<string, WeakMap<Page, Found<T>>>;
/** One kind: where what's found is kept, and how a page's text, as someone is shown it, is read for it. */
interface Kind<T> {
  readonly kept: Kept<T>;
  readonly read: (shown: string, title: string) => { items: T[]; headings: string[]; levels: number[] };
  /** Whether one should have been done by now: those go first. */
  readonly late?: (item: T) => boolean;
}

const NONE: Found<never> = { items: [], headings: [], levels: [], teams: [] };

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
  /** People's comments on the repo's pages: no part of a load, so nothing that reads one meets a comment. */
  readonly comments: CommentStore;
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
  ) {
    this.comments = new CommentStore(root);
  }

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
      const redacted = redact(p.body);
      const body = redacted === p.body ? p.body : redacted; // one string for both
      // The title, the description and the headings as the body: a link in them to a hidden
      // page ranks nothing. The headings are read from the redacted body.
      return { title: redact(p.title), headings: extractHeadings(body), description: p.description && redact(p.description), body, keywords: [p.id, ...(p.applies_to ?? [])] };
    };
    const entries = repo.pages.map(entry);
    const index = new SearchIndex(entries, { positions: this.opts.positions });
    // Agents are answered from a draft's verified copy, so they search its text, in the same order,
    // so a hit's index is the page's either way. A second index only while a copy is served.
    const agentIndex = repo.verified?.size ? new SearchIndex(repo.pages.map((p) => entry(served(repo, p))), { positions: this.opts.positions }) : index;
    // The snapshot is recomputed on first use, so it always names what is being served.
    // The records' stamp is the one taken before the ref was read: a move after it shows as a change.
    this.loaded = { repo, index, guestIndex: null, openBodies: new Map(repo.pages.map((p, i) => [p, entries[i]!.body])), openWords: new Map(), agentIndex, mirror, mirrorViews: new Map(), titles: new Map(), titleTeams: new Map(), tasks: new Map(), deadLinks: new Map(), lengths: new Map(), collections: new Map(), fields: new Map(), addresses: new Map(), origin: originOf(this.root), openTexts: new Map(), commentTexts: new WeakMap(), inputs: this.inputsStamp(repo, repo.records?.stamp ?? ""), day: formatDate(utcToday(now)), pages, copies, snap: null };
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
  /** What the session's client calls itself, once it has said (`writtenFrom`). createMcpServer sets it. */
  clientName: (() => string | undefined) | null = null;
  /** What one list over every page's comments may read, or a test's. */
  commentsWork = OPEN_COMMENTS_WORK;
  /** How long an agent's `read` waits for a page's sources, or a test's. */
  sourceWait = SOURCE_WAIT_MS;
  /** The same for the files a page names that are gone. */
  goneWait = GONE_WAIT_MS;
  /** The web app's address for a page, where the login service serves this folder: what an agent's verify hands its person (local mode). */
  pageLink: ((id: string) => string | null) | null = null;
  /** Tests: run inside the folder's lock as a change of several files is built (local mode). */
  beforeBuild: (() => void) | null = null;
  /** Tests: run as `draft_page` adds a page to a draft PR, after its head was read and before it moves. */
  beforeDraftAdd: (() => void) | null = null;
  /** Tests: after each file a folder write writes (`FolderLander`'s `onWritten`). */
  folderWritten: ((path: string) => void) | null = null;
  /** The pages this session drafted: an agent filling one in isn't asked what to cut. */
  private readonly made = new Map<string, Drafted>();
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

  /**
   * Team ACLs whose content this session has seen (write-path taint check), by anything but a page's
   * own text: a team's page, or a list that shows one.
   */
  private readonly seen = new Set<string>();

  /**
   * The rest of it, by page id: the teams whose pages that page's own text has named, that text (where
   * the page was, and as this session was shown it), and the pages it goes to, by id and path, with
   * their teams. Taint for every page but that one, whose text holds as much already; a change to that
   * one is held to what it keeps from its other readers (`refuseShown`). It only grows: what was once
   * shown can still be written.
   */
  private readonly named = new Map<string, { teams: Set<string>; texts: { path: string; text: string; shown: string }[]; linked: Map<string, string> }>();

  /**
   * By page id, the version whose text this session was last given: what verify covers when it's sent
   * none, and what an agent's whole new `body` may replace while a change waits (`refuseUnread`).
   */
  private readonly textGiven = new Map<string, string>();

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

  /** When git last changed each page, or why it can't be known, from the history there is now. */
  private async changeDates() {
    return datesOr(await this.history(), this.root, this.current().config.knowledge_root);
  }
  
  /** How the records branch is fetched after a verify (replaced in tests). */
  private fetchRecords: (root: string, remote: string) => Promise<boolean> = fetchRecords;

  /** How ownPr waits for GitHub to catch a PR up with its branch (replaced in tests). */
  private sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

  /** Who calls: one identity for a whole tool call (`perCall`). */
  private readonly identity: IdentitySource;

  /**
   * Since when GitHub can't be reached, for a call whose caller is unconfirmed; null otherwise. A call that
   * ended before it settled who they are (one the SDK refuses, a write GitHub didn't answer) settles it here,
   * where the policy could make it so, for its mark and its audit event to say the same.
   */
  async outage(): Promise<{ since: string } | null> {
    const call = thisCall();
    if (!call?.who) {
      try {
        if (this.policy().github_unreachable === "internal") await this.identity.get();
      } catch {
        return null; // refused, or a config that no longer parses: nobody is answered as unconfirmed
      }
    }
    return call?.who?.unconfirmed ?? null;
  }

  /**
   * `loader`: a load shared with other services (`docsworth serve`'s sessions); else its own.
   * `team`: team mode, where the person writes through the server's account (`identity.github`).
   */
  constructor(
    private readonly root: string,
    identity: IdentitySource,
    private readonly now: () => Date = () => new Date(),
    loader?: RepoLoader,
    private readonly team?: TeamWrites,
  ) {
    this.identity = perCall(identity);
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

  /** Every page id, team, applies_to tag and folder the repo uses: what an audited argument may record. */
  knownValues(): { ids: Set<string>; teams: Set<string>; tags: Set<string>; folders: Set<string>; fields: Set<string> } {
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
      folders: foldersOf(repo.pages, repo.config.knowledge_root),
      fields: new Set(repo.config.collections.flatMap((c) => c.fields.map((f) => f.name))),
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
      ...(s.citable && changedSinceVerified(this.repo, this.now()).changed.has(page) ? { changed_since_verified: true as const } : {}),
    };
  }

  /** Why a page that can't be cited can't, as `who` may be told. */
  private reasonFor(s: Pick<PageStatus, "gate_reason">, who: Identity): string {
    return who.guest ? reasonForGuest(s.gate_reason!) : s.gate_reason!;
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

  /** Page `id`, where there is one `who` can see. */
  private pageFor(id: unknown, who: Identity): Page | undefined {
    const page = typeof id === "string" ? this.current().byId.get(id) : undefined;
    return page && canSee(page, who) ? page : undefined;
  }

  private resolve(id: unknown, who: Identity): Page {
    const page = this.pageFor(id, who);
    if (!page) throw new ToolError("not_found", `no page with id \`${String(id)}\``);
    return page;
  }

  /** Any restricted page represented in a response (content, snippet or just its title)
   *  taints the session for the write-path check. */
  private taint(pages: Iterable<Pick<Page, "acl">>): void {
    for (const { acl } of pages) if (acl !== ACL_INTERNAL) this.seen.add(acl);
  }

  /**
   * Taint for pages a listing names by title: each page, and the teams whose pages its title, as
   * `who` is shown it, names (a title can link to a team's page that `who` sees). Only on what a
   * response returns, once it's chosen.
   */
  private taintShown(pages: Iterable<Page>, who: Identity): void {
    for (const p of pages) {
      this.taint([p]);
      if (this.titleTeams(p, who).length) this.nameOwn(p, who, [[p.title, this.titleOf(p, who)]]);
    }
  }

  /**
   * Notes what `page`'s own text names, in `texts` (each as written, and as `who` is shown it), and
   * `linked`, the pages it goes to, whose ids and paths an answer gives beside the text.
   */
  private nameOwn(page: Page, who: Identity, texts: readonly (readonly [text: string, shown: string])[], linked: readonly Pick<Page, "id" | "path" | "acl">[] = []): void {
    const own = this.named.get(page.id) ?? { teams: new Set<string>(), texts: [], linked: new Map<string, string>() };
    for (const { id, path, acl } of linked)
      if (acl !== ACL_INTERNAL) {
        own.teams.add(acl);
        own.linked.set(`${id}\n${path}`, acl);
      }
    for (const [text, shown] of texts) {
      const teams = this.teamsNamed(page, who, text, shown);
      for (const { acl } of teams) own.teams.add(acl);
      if (teams.length && !own.texts.some((t) => t.path === page.path && t.shown === shown && t.text === text)) own.texts.push({ path: page.path, text, shown });
    }
    if (own.teams.size) this.named.set(page.id, own);
  }

  /** The teams whose pages this session has seen anything of: but, given `own`, by that page's text alone. */
  private taintFor(own?: string): string[] {
    return [...new Set([...this.seen, ...[...this.named].flatMap(([id, n]) => (id === own ? [] : [...n.teams]))])];
  }

  /** Every one of them. */
  private get tainted(): ReadonlySet<string> {
    return new Set(this.taintFor());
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

  /** A page's path under the knowledge root. */
  private under(path: string): string {
    return path.slice(this.repo.config.knowledge_root.length + 1);
  }

  /**
   * The collections `who` is told of: those whose folder holds a page they can see. The rest are as if they weren't declared,
   * in every answer and refusal, so whatever names one, or a field or an option of it, comes through here, or from a page they were
   * shown in it. Whoever the policy refuses `read` is told of none: a value is page text. Kept per load and audience, as titles are.
   */
  private collectionsFor(who: Identity): readonly Told[] {
    const { collections, policy, github, knowledge_root: root } = this.repo.config;
    // `ui_page`, which answers to the policy's `read` as `read` does, and which a guest may call.
    if (!collections.length || toolRefusal(policy, github.org, "ui_page", who)) return [];
    const key = audience(who);
    let told = this.loaded.collections.get(key);
    if (!told) {
      const pages = visiblePages(this.repo, who);
      told = collections.flatMap((collection) => {
        const at = `${root}/${collection.folder}/`;
        const audiences = new Set(pages.filter((p) => p.path.startsWith(at)).map((p) => p.acl));
        // A page for everyone says that the folder is there, whatever its title names: that isn't given.
        return audiences.size ? [{ collection, teams: audiences.has(ACL_INTERNAL) ? [] : [...audiences] }] : [];
      });
      this.loaded.collections.set(key, told);
    }
    return told;
  }

  /** The collection the page at `path` is in, of those `who` is told of. */
  private collectionOf(path: string, who: Identity): Collection | undefined {
    return collectionAt(this.collectionsFor(who).map((t) => t.collection), this.under(path));
  }

  /** Is the page at `path` in a collection that `who` is told of? In another, its values are held as strictly as in none. */
  private collected(path: string, who: Identity): boolean {
    return this.collectionOf(path, who) !== undefined;
  }

  /**
   * The fields `page` says something of that nothing will show once it's at `path`: it leaves its collection, or the one it goes to hasn't
   * them. The page keeps them. One that `who` isn't told of is as none, there and here. `open`: as everyone is told it, for a pull request.
   */
  private fieldsLeft(page: Page, who: Identity, path: string, open = false): string[] {
    const told = this.collectionsFor(who);
    const { collection, fields } = this.fieldsShown(page, who);
    if (!fields.length || !told.some((t) => t.collection === collection)) return [];
    const to = collectionAt(told.filter((t) => !open || !t.teams.length).map((t) => ({ folder: t.collection.folder, told: t })), this.under(path))?.told;
    if (to) this.tell([to], page.acl);
    return fields.map((f) => f.def.name).filter((name) => !to || !defOf(to.collection, name));
  }

  /** The collection a write sets fields by, for a page of `acl` at `path`: only one `who` is told of. Telling them its fields, by what's refused, tells of it. */
  private collectionToSet(path: string, acl: string, who: Identity): Collection {
    const told = this.collectionsFor(who);
    const its = collectionAt(told.map((t) => ({ folder: t.collection.folder, told: t })), this.under(path));
    if (!its) throw new ToolError("invalid", "`fields` are a collection's, and no collection you can see has that page: leave them out, or say it in the page's text");
    this.tell([its.told], acl);
    return its.told.collection;
  }

  /** Refuses `fields` that the page of `acl` at `path` can't have; the collection it's in. */
  private checkFit(fields: Record<string, Written | null>, path: string, acl: string, who: Identity): Collection {
    const collection = this.collectionToSet(path, acl, who);
    for (const [name, v] of Object.entries(fields))
      if (v !== null && asLine(v).includes(RESTRICTED)) throw new ToolError("invalid", `\`fields.${name.slice(0, 100)}\` can't hold \`${RESTRICTED}\`, which \`read\` shows in place of a link you can't see`);
    try {
      fitFields(fields, collection);
    } catch (err) {
      throw new ToolError("invalid", (err as Error).message);
    }
    return collection;
  }

  /**
   * Notes that an answer tells of `told`: where only teams' pages say that it's there, it tells of them, as a folder's name does
   * (`dirsShown`). `acl`: the answer is of a page of that audience, whose readers are told of it by that team's pages alone.
   */
  private tell(told: Iterable<Told>, acl?: string): void {
    for (const { teams } of told) {
      const its = teams.filter((t) => t.toLowerCase() === acl?.toLowerCase());
      this.taint((its.length ? its : teams).map((t) => ({ acl: t })));
    }
  }

  /** What the wiki pages served whose addresses hold no id are known by (`addressKey`), hidden from anyone or not. Kept per load. */
  private addressesServed(): readonly string[] {
    if (this.addresses?.of !== this.mirror) this.addresses = { of: this.mirror, keys: this.mirror.flatMap((m) => addressKey(m) ?? []) };
    return this.addresses.keys;
  }
  private addresses: { of: readonly MirrorPage[]; keys: readonly string[] } | null = null;

  /**
   * What `page` says of its collection's fields, each text through `as`, which gives it as someone may see it. A value that fits
   * a date, a number, a checkbox or an option can name no page (`optionProblem`), so only a text, a list's and one that doesn't fit are read,
   * and of those what could (`couldName`).
   */
  private fieldsAs(page: Pick<Page, "path" | "fields">, as: (text: string) => string): { collection?: Collection; fields: FieldShown[]; texts: [text: string, shown: string][] } {
    const collection = collectionAt(this.repo.config.collections, this.under(page.path));
    const texts: [string, string][] = [];
    const addresses = this.addressesServed();
    const seen = (text: string) => {
      if (!couldName(text, addresses)) return text;
      const shown = as(text);
      texts.push([text, shown]);
      return shown;
    };
    const fields = (page.fields && collection ? collection.fields : []).flatMap((def): FieldShown[] => {
      const written = Object.hasOwn(page.fields!, def.name) ? page.fields![def.name]! : "";
      const read = valueOf(def, written);
      if (!read) return [];
      if ("problem" in read) {
        // As it's written, and made a line only once it's as they may see it. A list as its entries, so that a form for it holds them apart.
        const [its, shown] = [textsOf(written), textsOf(written).map(seen)];
        // A map too long for a line is only said to be there. Cut, half a link in it would name a page to a person, and to nothing that hides it.
        const lines = shown.map((t) => (typeof written === "object" && "odd" in written && t.length > MAX_TEXT ? "…" : asLine(t)));
        return [{ def, value: Array.isArray(written) ? lines : lines[0]!, invalid: true, redacted: !isDeepStrictEqual(shown, its) }];
      }
      const { value } = read;
      const shown = def.type === "text" ? seen(value as string) : def.type === "list" ? (value as readonly string[]).map(seen) : value;
      return [{ def, value: shown, invalid: false, redacted: !isDeepStrictEqual(shown, value) }];
    });
    return { ...(collection ? { collection } : {}), fields, texts };
  }

  /** The same for `who`, kept per load and audience like `titleOf`, with the teams its texts name to them. */
  private fieldsShown(page: Page, who: Identity): FieldsShown {
    if (!this.repo.config.collections.length) return NO_FIELDS;
    const key = audience(who);
    let known = this.loaded.fields.get(key);
    if (!known) this.loaded.fields.set(key, (known = new WeakMap()));
    let its = known.get(page);
    if (!its) {
      const { texts, ...rest } = this.fieldsAs(page, (text) => this.pageText(page, who, text));
      const naming = texts.map((t) => ({ t, teams: who.teams.size ? this.teamsNamed(page, who, ...t).map((n) => n.acl) : [] })).filter((n) => n.teams.length);
      known.set(page, (its = { ...rest, naming: naming.map((n) => n.t), teams: [...new Set(naming.flatMap((n) => n.teams))] }));
    }
    return its;
  }

  /** `page`'s fields as an answer gives them, and that it does noted as its own text is. Nothing for a page that has none. */
  private fieldsSaid(page: Page, who: Identity): Pick<ReadPage, "fields" | "invalid_fields"> {
    const { fields, naming } = this.fieldsShown(page, who);
    if (naming.length) this.nameOwn(page, who, naming);
    const invalid = fields.filter((f) => f.invalid).map((f) => f.def.name);
    return { ...(fields.length ? { fields: Object.fromEntries(fields.map((f) => [f.def.name, f.value])) } : {}), ...(invalid.length ? { invalid_fields: invalid } : {}) };
  }

  /** The same for the web app, which also draws their inputs: the page's collection, whether or not the page says anything of it, and those of its values that `who` can't replace. */
  private fieldsForApp(page: Page, who: Identity): { collection?: Collection; redacted_fields?: string[] } & Pick<ReadPage, "fields" | "invalid_fields"> {
    const { collection, fields } = this.fieldsShown(page, who);
    const redacted = fields.filter((f) => f.redacted).map((f) => f.def.name);
    return { ...(collection ? { collection } : {}), ...this.fieldsSaid(page, who), ...(redacted.length ? { redacted_fields: redacted } : {}) };
  }

  /** The order a collection's pages are shown in: by what `sort` names, as each is shown it, with those that say nothing of it last either way; then by title. */
  private inCollectionOrder(pages: Page[], collection: Collection, { by, down }: Sort, who: Identity): Page[] {
    const def = defOf(collection, by);
    const valueIn = (p: Page): FieldValue | undefined => {
      if (def) return this.fieldsShown(p, who).fields.find((f) => f.def === def && !f.invalid)?.value;
      return by === "title" ? this.titleOf(p, who) : by === "owner_team" ? p.owner_team : p.last_verified;
    };
    const rows = pages.map((page) => ({ page, value: valueIn(page), title: this.titleOf(page, who) }));
    const compare = (a: FieldValue, b: FieldValue) => (def ? compareValues(def, a, b) : String(a).localeCompare(String(b)));
    rows.sort((a, b) =>
      (a.value === undefined || b.value === undefined ? Number(a.value === undefined) - Number(b.value === undefined) : (down ? -1 : 1) * compare(a.value, b.value)) || a.title.localeCompare(b.title) || a.page.path.localeCompare(b.page.path));
    return rows.map((r) => r.page);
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

  /**
   * The page that a search's query names, by its place in `repo.pages`; -1 for none. A word with a `/` in it or a page's
   * extension, or the whole query, is read as `docsworth alerts` reads a runbook's link, then as a path from the knowledge root. Read over
   * the pages `who` can see and no others: a hidden page, or one that didn't load, can have a route that one of theirs has.
   */
  private pageNamed(query: string, who: Identity): number {
    const asked = addressWords(query).filter((w) => w.includes("/") || w.endsWith(".md")).slice(0, ADDRESS_WORDS);
    if (!asked.length) return -1;
    const { repo, addresses, origin } = this.loaded;
    const key = audience(who);
    let read = addresses.get(key);
    if (!read) {
      const pages = visiblePages(repo, who);
      read = linkReader({ ...repo, pages, invalid: [], byId: new Map(pages.map((p) => [p.id, p])), byPath: new Map(pages.map((p) => [p.path, p])) }, origin);
      addresses.set(key, read);
    }
    for (const word of asked)
      for (const link of [word, `${repo.config.knowledge_root}/${word}`]) {
        const target = read(link);
        if ("page" in target) return repo.pages.indexOf(target.page);
      }
    return -1;
  }

  /**
   * The pages that a search's query names, by their places in `repo.pages`: the one at an address or a path in it (`pageNamed`), then those that
   * describe a file whose path is in it, as `docsworth describes` finds them: by `sources` first, then by their text, each as they rank in `hits`,
   * but that of those told by their text, the ones that can be cited come before the rest, and records of a time (`isRecord`) after both.
   * Of the pages `accept` takes, all of which `who` can see, read as `as` gives them, and only from what they're shown: a path that's redacted
   * for them names nothing.
   */
  private pagesNamed(query: string, who: Identity, hits: readonly Hit[], accept: (index: number) => boolean, as: (page: Page) => Page): Set<number> {
    const { pages } = this.repo;
    const named = new Set([this.pageNamed(query, who)].filter((i) => i >= 0));
    // A name with no `/` and no extension (`Makefile`) is a word like any other, unless it's all that's asked. `deploy.sh:12` is its line.
    const asked = addressWords(query).filter((w, i) => /\.\w+$/.test(w) || (!/\s/.test(w) && (i === 0 || w.includes("/")))).slice(0, ADDRESS_WORDS);
    // A pattern (`docs/*`) names no file, and a word that ends in a dot is still being typed.
    const files = new Set(asked.map((w) => w.replace(/(?::\d+)+$/, "").replace(/^(?:\.?\/)+/, "")).filter((f) => !/[*?]|\.$/.test(f)));
    if (!files.size) return named;
    // The hits, then the rest: no word of `sources` is in the index, nor of a link to a team's page.
    const ranked = [...new Set([...hits.map((h) => h.index), ...pages.keys()])].filter(accept);
    for (const i of ranked) {
      const page = as(pages[i]!);
      if (page.sources?.some((s) => files.has(s.path) && this.pageText(page, who, s.path) === s.path)) named.add(i);
    }
    // After them, those that name a folder the file is in.
    for (const i of ranked) {
      const page = as(pages[i]!);
      if (page.sources?.some((s) => [...files].some((f) => isAt(s.path, f)) && this.pageText(page, who, s.path) === s.path)) named.add(i);
    }
    const prefix = knowledgePrefix(this.root);
    // `scripts/deploy.sh` on a page is the one in the page's own folder, where there is one. That a file is beside a page they can't see isn't said.
    const there = new Map<string, boolean>();
    const isThere = (path: string) => {
      if (who.guest) return false; // nor, to someone without the repository, that one is beside a page they can
      if (!there.has(path)) there.set(path, this.besideVisible(path, who) && attachmentFile(this.root, this.repo.config.knowledge_root, path) !== null);
      return there.get(path)!;
    };
    // No text names one like `Makefile`: a word in a code span, and a link with no extension reads as one to a page that isn't there.
    const inText = [...files].filter((f) => /[/.]/.test(f));
    const now = this.now();
    const last = (page: Page) => (isRecord({ path: page.path, page }) ? 2 : 0) + (pageStatus(page, this.repo, now).citable ? 0 : 1);
    const likely = (inText.length ? ranked : []).flatMap((index) => {
      const page = as(pages[index]!);
      return !named.has(index) && mayName(page.body, prefix + page.path, ...inText) ? [{ index, page, last: last(page) }] : [];
    });
    let found = 0;
    // Each page parsed counts, whether what names the file on it shows or not, so a page that's hidden from them changes nothing.
    for (const { index, page } of likely.sort((a, b) => a.last - b.last).slice(0, PARSED_MOST)) {
      if (found >= DESCRIBING_MOST) break;
      const from = prefix + page.path;
      const nearer = inText.map((f) => posix.join(posix.dirname(page.path), f)).filter(isThere);
      const says = (text: string) => namedInFull(text, latin1(from), inText.map(latin1), nearer.map((f) => latin1(prefix + f))).size > 0;
      if (!says(page.body) || !says(this.pageText(page, who))) continue;
      named.add(index);
      found++;
    }
    return named;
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
    const cut = (markdown: string) => snippet(asText ? plainText(markdown) : markdown, query);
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
    // Mirrored pages, from this caller's view only. Filters on page type and owner don't apply to them.
    const view = this.mirror.length && !args.type && !args.applies_to ? this.mirrorView(who) : null;
    const acceptMirrored = (i: number) => !args.owner_team || view!.pages[i]!.owner_team === args.owner_team;
    // Judged by the pages searched, all of which the caller can see: a hidden page with the name whole changes nothing.
    const query = namesAsWords(args.query, (term) => this.agentIndex.has(term, accept) || Boolean(view?.index.has(term, acceptMirrored)));

    const results: SearchResult[] = [];
    const excluded: Excluded[] = [];
    let pending = false;
    let changed = false;
    let superseded = false;
    const replaced = (page: Page) => {
      const by = this.supersededBy(page, who);
      superseded ||= Boolean(by.superseded_by);
      return by;
    };
    const hits = this.agentIndex.search(query, Infinity, accept);
    for (const hit of namedFirst(hits, this.pagesNamed(args.query, who, hits, accept, (p) => served(repo, p)), accept, limit * 3)) {
      const page = served(repo, repo.pages[hit.index]!);
      const status = pageStatus(page, repo, now);
      if (!status.citable && !includeStale) {
        if (excluded.length < 5) excluded.push({ id: page.id, title: this.titleOf(page, who), owner_team: page.owner_team, reason: status.gate_reason!, ...replaced(page) });
        continue;
      }
      if (results.length >= limit) continue;
      const summary = this.summary(page, who, repo.pages[hit.index]!);
      pending ||= Boolean(summary.pending);
      changed ||= Boolean(summary.changed_since_verified);
      results.push({
        ...summary,
        snippet: cut(this.pageText(page, who)),
        score: hit.score,
        ...(status.citable ? {} : { gate: status.gate_reason }),
        ...replaced(page),
      });
    }
    // Mirrored pages, in a list of their own: never in `results`, never citable.
    const mirrored: MirroredHit[] = [];
    if (view) {
      for (const hit of view.index.search(query, MIRROR_LIMIT * 3, acceptMirrored)) {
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
    const notes = [...(excluded.length ? [NOT_CITABLE_NOTE] : []), ...(superseded ? [SUPERSEDED_NOTE] : []), ...(pending ? [PENDING_NOTE] : []), ...(changed ? [CHANGED_NOTE] : []), ...(mirrored.length ? [MIRRORED_NOTE] : [])];
    return { results, excluded, ...(mirrored.length ? { mirrored } : {}), ...(notes.length ? { note: notes.join(" ") } : {}), ...(asText ? { snippets: "text" as const } : {}) };
  }

  /** A page that isn't citable comes back without its text unless `include_stale` (and the policy allows it). */
  async read(args: { id: string; include_stale?: boolean }) {
    // GitHub and git are asked first, so that what's given is still from one look at the repo, after every wait.
    const [asked, gone] = await this.askFirst(args);
    const read = await this.readWith("read", args, true, false, true);
    if (read.kind === "mirror") return read.shown;
    const { shown, page } = read;
    if (shown.content === undefined) return shown;
    this.sayGone(shown, page, read.who, gone);
    if (!shown.citable) {
      // Of one given with `include_stale`, only a link: what to check it against. "Go by this page" isn't so of it.
      const truth = this.truthSaid(page, read.who, []);
      if (truth?.where === "elsewhere") shown.source_of_truth = truth;
      return this.withNote(shown);
    }
    // A page whose sources became others meanwhile: nothing is known of those. Nor is one of this repository named by a path that's
    // a hidden page's by now: the person's teams, and the pages, can be others than when it was asked about.
    const hid = asked?.own.filter((f) => this.pageText(page, read.who, f.path) !== f.path) ?? [];
    const told = (f: SourceFile) => !hid.some((h) => sameSource(h, f));
    const said = pinsOf(page) === asked?.pins ? { files: asked.files.filter(told), changed: asked.changed.filter(told), unchecked: asked.unchecked || hid.length > 0 } : null;
    const { files, changed, unchecked } = said ?? { files: [], changed: [], unchecked: namesSources(page) };
    const truth = this.truthSaid(page, read.who, files);
    if (truth) shown.source_of_truth = truth;
    // One of this repository's that's gone, and that the text names too, is said once: in `names_gone`, whose note says what will happen.
    const isSaid = (c: ChangedFile) => c.change === "removed" && shown.names_gone?.some((g) => g.path === c.path) && asked!.own.some((o) => sameSource(o, c));
    const left = changed.filter((c) => !isSaid(c));
    if (left.length) {
      shown.source_changed = true;
      shown.changed_sources = left;
    }
    if (unchecked) shown.source_unchecked = true;
    this.taintSources(page, read.who, [...changed, ...(truth?.where === "code" ? files : [])]);
    return this.withNote(shown);
  }

  /** `shown`, with the note on all it says of the page, where there's something to say. */
  private withNote(shown: ReadPage, denied = false): ReadPage {
    const note = readNote(shown, denied);
    if (note) shown.note = note;
    return shown;
  }

  /**
   * What an agent about to read a page is told of its sources (`askSources`), and of the files it names that are gone (`askGone`),
   * asked for side by side. It refuses who `read` refuses, in the same words, before anything is asked.
   */
  private async askFirst(args: { id: string; include_stale?: boolean }) {
    const who = await this.identity.get();
    this.permit("read", who);
    if (typeof args.id === "string" && args.id.startsWith("mirror:")) return [null, null] as const;
    const page = served(this.current(), this.resolve(args.id, who));
    const { citable } = pageStatus(page, this.repo, this.now());
    const withText = citable || (Boolean(args.include_stale) && this.repo.config.policy.include_stale !== "denied");
    return Promise.all([citable ? this.askSources(page, who) : null, withText ? this.askGone(page, who) : null]);
  }

  /**
   * The files `page` names that are gone, from its text as `who` is shown it and never from the file, so a hidden link's text names
   * none; null for none, or where git can't say within `goneWait`. Whatever goes wrong, the page is still read. In a checkout only:
   * a folder's hidden history holds its pages and attachments, and asking it would write there.
   */
  private async askGone(page: Page, who: Identity): Promise<{ text: string; files: GoneFile[] } | null> {
    const text = this.pageText(page, who);
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<null>((done) => void (timer = setTimeout(done, this.goneWait, null)));
    const asked = goneNamed(this.git, this.root, [{ path: page.path, raw: this.fileOf(page), shown: text }]);
    const found = await Promise.race([asked, late]).finally(() => clearTimeout(timer));
    return found?.[0]?.length ? { text, files: found[0] } : null;
  }

  /** Puts what `askGone` found in `shown`. */
  private sayGone(shown: ReadPage, page: Page, who: Identity, gone: { text: string; files: GoneFile[] } | null): void {
    // Only of the text it was asked about: the page, or what `who` may see of it, can have changed while git was read.
    if (!gone || shown.content !== gone.text) return;
    // One that would tell of a page they can't see isn't given, or counted.
    const files = this.filesTold(page, who, gone.files);
    if (!files.length) return;
    shown.names_gone = files.slice(0, GONE_SHOWN).map(({ path, removed }) => ({ path, removed }));
    if (files.length > GONE_SHOWN) shown.names_gone_others = files.length - GONE_SHOWN;
    this.nameOwn(page, who, shown.names_gone.map(({ path }) => [path, path] as const));
  }

  /**
   * Where `page` says its truth lives, as an agent is told; null where it doesn't say. A link is the page's own
   * text: shown as `who` may see it, and noted as the rest of its text is.
   */
  private truthSaid(page: Page, who: Identity, files: SourceFile[]): TruthSaid | null {
    const value = page.source_of_truth;
    if (value === undefined) return null;
    if (value === "page") return { where: "page" };
    if (value === "code") return files.length ? { where: "code", files } : { where: "code" };
    const url = this.pageText(page, who, value);
    this.nameOwn(page, who, [[value, url]]);
    return url === value ? { where: "elsewhere", url } : { where: "elsewhere" };
  }

  /**
   * What an agent about to read `page`, a citable one, is told of its sources, and which they were: those that
   * changed, and whether any couldn't be told. Null for a page that names none. Of one that couldn't be told,
   * neither its name nor why: it may be a page of this repo, or in a repository the caller can't read.
   */
  private async askSources(page: Page, who: Identity): Promise<(SourcesSaid & { pins: string; own: SourceFile[] }) | null> {
    if (!namesSources(page)) return null;
    const pins = pinsOf(page);
    const read = page.sourcesProblem ? null : this.sourcesAs(who, page);
    if (!read) return { pins, own: [], files: [], changed: [], unchecked: true };
    // What's known of each source, at its place. Every one is waited for, up to the wait's end: an agent given
    // one name of two would check that file alone. Past it, what was asked goes on into the caller's cache.
    // Whatever goes wrong with the check, the page is still read: a source with nothing here is unchecked.
    const known: ReturnType<typeof sourceState>[] = [];
    const own: SourceFile[] = [];
    let timer: NodeJS.Timeout | undefined;
    await new Promise<void>((done) => {
      timer = setTimeout(done, this.sourceWait);
      checkSources([page], read.gh, { ...read.opts, each: (s, i) => void ((known[i] = sourceState(s)), s.own && own.push({ repo: s.repo, path: s.path })) }).then(() => done(), () => done());
    });
    clearTimeout(timer);
    const said: SourcesSaid = { files: [], changed: [], unchecked: false };
    for (const [i, source] of page.sources!.entries()) {
      const now = known[i];
      const folder = now && "folder" in now ? { folder: true as const } : {};
      if (now && "repo" in now) said.files.push({ repo: source.repo, path: source.path, ...folder });
      if (now?.state === "changed") said.changed.push({ ...source, ...folder, change: now.change });
      else if (now?.state !== "unchanged") said.unchecked = true;
    }
    return { pins, own, ...said };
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
    // The change that waits, for an agent to build on: asked for, as any text that isn't citable is.
    const change = pending && Boolean(args.include_stale) && !denied;
    const fields = change ? this.waitingFields(file, page, who) : undefined;
    const problems = agent ? this.problemsWith(page) : {};
    const shown: ReadPage = {
      ...this.summary(page, who, file),
      review_every: page.review_every,
      acl: page.acl,
      // Only ids the caller could look up: a hidden page's id would name it, and so would
      // the id of a page that didn't load (its ACL can't be read). A mirrored page's id
      // can't be here: `supersedes` holds canonical ids, which can't hold the `:` every
      // mirror id has (schema.ts `ID`), so a page that names one doesn't load at all.
      supersedes: (page.supersedes ?? []).filter((id) => this.showsId(id, who)),
      // Agents' alone: a view of the web app names by itself only what adds nothing to its taint (`replacements`).
      ...(agent ? this.supersededBy(page, who) : {}),
      ...problems,
      applies_to: page.applies_to ?? [],
      flags,
      ...(s.citable ? {} : { gate_reason: this.reasonFor(s, who) }),
      // A page that isn't citable: its owner and why, never its text, as search's `excluded`.
      ...(withText ? { ...this.fieldsSaid(page, who), content: this.pageText(page, who) } : {}),
      ...(change ? { draft_content: this.pageText(file, who) } : {}),
      ...(fields ? { draft_frontmatter: fields } : {}),
    };
    this.withNote(shown, Boolean(args.include_stale) && denied);
    // The description as `who` may see it, for ui_page: free text, so a link in it to a page
    // they can't see is redacted as the body's is. From this same look at the repo.
    const description = typeof page.description === "string" ? this.pageText(page, who, page.description) : null;
    // The file's text where the change that waits was given too, else that of the version answered from.
    const given = change ? file : withText ? page : null;
    if (given?.blob) this.textGiven.set(page.id, given.blob);
    return { kind: "page" as const, shown, page, who, repo, description };
  }

  /**
   * The fields `file`'s change sets, against `page`, the version agents are answered from: those
   * `propose_edit`'s `frontmatter` replaces without naming what was there (any other changes only by
   * `edits`, which must match the file). Each as `who` is shown it, and compared so: a change to
   * nothing but a link they can't see isn't told. Undefined when there are none.
   */
  private waitingFields(file: Page, page: Page, who: Identity): WaitingFields | undefined {
    const as = (p: Page): Required<Omit<WaitingFields, "fields">> => ({
      title: this.titleOf(p, who),
      type: p.type,
      review_every: p.review_every,
      description: typeof p.description === "string" ? this.pageText(p, who, p.description) : null,
      source_of_truth: p.source_of_truth === undefined ? null : this.pageText(p, who, p.source_of_truth),
    });
    const was = as(page);
    const now = as(file);
    // The change's link is the page's text as much as the one it replaces: noted where it's given.
    if (file.source_of_truth !== undefined && now.source_of_truth !== was.source_of_truth) this.nameOwn(page, who, [[file.source_of_truth, now.source_of_truth!]]);
    const set = Object.entries(now).filter(([field, value]) => value !== was[field as keyof typeof was]);
    const [before, after] = [page, file].map((p) => new Map(this.fieldsShown(p, who).fields.map((f) => [f.def.name, f.value]))) as [Map<string, FieldValue>, Map<string, FieldValue>];
    const fields = [...new Set([...before.keys(), ...after.keys()])].filter((name) => !isDeepStrictEqual(before.get(name), after.get(name)));
    if (fields.length) this.fieldsSaid(file, who); // the change's, noted as they're given
    if (!set.length && !fields.length) return undefined;
    return { ...(Object.fromEntries(set) as WaitingFields), ...(fields.length ? { fields: Object.fromEntries(fields.map((name) => [name, after.get(name) ?? null])) } : {}) };
  }

  /**
   * The pages that replace `page`, of those `who` can see, for an agent's answer about it. An id of a
   * team's page is something of that page, and so is the link a team's retired page gives to the one
   * named. `page`'s own text holds neither, so they taint as rows for those pages would.
   */
  private supersededBy(page: Page, who: Identity): { superseded_by?: string[] } {
    const { pages, through } = replacedBy(this.repo, page, (p) => canSee(p, who));
    if (!pages.length) return {};
    this.taint([...pages, ...through]);
    return { superseded_by: pages.map((p) => p.id) };
  }

  /**
   * The same, for the page's view in the web app: by title, and without `all` only those that add nothing to
   * what the page itself taints with, found through no other. `others` counts the rest `who` can see. A page
   * they can't see is neither named nor counted, nor is its title looked at (`canSee` comes first).
   */
  private replacements(page: Page, who: Identity, all: boolean): { pages: { id: string; title: string }[]; others: number } {
    const seen = replacedBy(this.repo, page, (p) => canSee(p, who));
    const shown = all ? seen : replacedBy(this.repo, page, (p) => canSee(p, who) && this.sameAudience(p, page.acl, who));
    this.taint(shown.through);
    this.taintShown(shown.pages, who);
    return { pages: shown.pages.map((p) => ({ id: p.id, title: this.titleOf(p, who) })), others: seen.pages.length - shown.pages.length };
  }

  /**
   * What an agent reading `page` is told of the problems reported with it: how many are open and since what
   * day, the same for everyone who can see the page, so there's nothing here to taint with. From what this
   * process has of the comments, with nothing waited for; and whatever is wrong with them, the page is read.
   */
  private problemsWith(page: Page): Pick<ReadPage, "problem_reported" | "problem_unchecked"> {
    const file = this.loader.comments.known(page.id, this.repo.config.github.repo ?? null);
    if (file === "unread") return { problem_unchecked: true };
    const open = file ? openProblems(file, page.acl) : [];
    return open.length ? { problem_reported: { count: open.length, since: open[0]!.at.slice(0, 10) } } : {};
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
   * can't hide a path; each value once, as an anchor's alias can hold the anchor itself. `text` is
   * the file `data` is of, whose collection's `fields` are read as they're shown (`fieldsHidden`).
   */
  private frontmatterHides(page: Page, who: Identity, data: Record<string, unknown>, text: string): boolean {
    const supersedes = data.supersedes ?? [];
    if ((Array.isArray(supersedes) ? supersedes : [supersedes]).some((id) => !this.showsId(id, who))) return true;
    const its = this.collected(page.path, who) ? writtenFields(text, data).fields : undefined;
    const { fields, ...rest } = data;
    return stringsIn(its ? rest : { ...rest, fields }).some((v) => this.pageText(page, who, v) !== v) || (its !== undefined && this.fieldsHidden(page, who, its).length > 0);
  }

  /**
   * The names of `fields`, as a version of `page` has them, whose values name a page `who` can't see. By what they're shown: an option is
   * the config's own text, shown as it is whatever pages are there (`optionProblem`), and refused, it would say that there's one. A field
   * the collection hasn't is shown nowhere, and read as any text.
   */
  private fieldsHidden(page: Page, who: Identity, fields: WrittenFields): string[] {
    const as = (text: string) => this.pageText(page, who, text);
    const { collection, fields: shown } = this.fieldsAs({ path: page.path, fields }, as);
    const others = Object.entries(fields).filter(([name, w]) => !(collection && defOf(collection, name)) && textsOf(w).some((t) => as(t) !== t));
    return [...shown.filter((f) => f.redacted).map((f) => f.def.name), ...others.map(([name]) => name)];
  }

  /**
   * A repo page's text as `who` may see it: links to pages, or mirrored pages, they can't see
   * redacted. The mirrored pages hidden from them are worked out here, not taken from their
   * mirror view: an audience that is only asked about (ui_page's taint) needs no index built.
   */
  private pageText(page: Pick<Page, "path" | "body">, who: Identity, body = page.body): string {
    return textFor(this.repo, this.mirror, page.path, who, body);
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

  async list(args: { path?: string; type?: PageType; fields?: Record<string, unknown> } = {}) {
    const who = await this.identity.get();
    this.permit("list", who);
    const repo = this.current();
    if (Object.keys(args.fields ?? {}).length) return this.listByFields({ ...args, fields: args.fields! }, who, repo);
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
    const index = folderIndex(inDir);
    if (!index && inDir.length === 0 && dirs.length === 0) throw new ToolError("not_found", `no directory \`${rel}\``);
    this.taintShown(inDir, who);
    return {
      path: rel,
      index: index ? summary(index) : null,
      pages: inDir.filter((p) => p !== index).map(summary),
      dirs: dirs.map((d) => (rel === "." ? d : `${rel}/${d}`)),
    };
  }

  /**
   * `list` with `fields`: the pages of every collection that has all of them whose values are those asked for, under `path` and
   * of `type`, by folder and then as each collection is sorted. What's asked is read as it was typed, and what a page says as the
   * caller is shown it. A page that isn't citable is named where it matches, as `search` names one, with none of its values and after the rest.
   */
  private listByFields(
    args: { path?: string; type?: PageType; fields: Record<string, unknown> },
    who: Identity,
    repo: Repo,
  ): { path?: string; type?: PageType; fields: Record<string, unknown>; pages: (PageSummary & Pick<ReadPage, "fields" | "invalid_fields">)[]; index?: undefined; dirs?: undefined } {
    if (args.type !== undefined && !PAGE_TYPES.includes(args.type)) throw new ToolError("invalid", `unknown type \`${args.type}\``);
    const { rel, dir } = this.folder(args.path, repo);
    const visible = visiblePages(repo, who).filter((p) => p.path.startsWith(`${dir}/`));
    if (rel !== "." && !visible.length) throw new ToolError("not_found", `no directory \`${rel}\``);
    const meets = (folder: string) => rel === "." || `${folder}/`.startsWith(`${rel}/`) || rel.startsWith(`${folder}/`);
    const there = this.collectionsFor(who).filter((t) => meets(t.collection.folder));
    const names = Object.keys(args.fields);
    const those = there.filter((t) => names.every((name) => defOf(t.collection, name)));
    const where = rel === "." ? "" : ` in \`${rel}\``;
    if (!those.length) {
      this.tell(there);
      const has = there.map(({ collection: c }) => `\`${c.folder}\` has ${c.fields.map((f) => `\`${f.name}\``).join(", ")}`);
      throw new ToolError("invalid", `no collection you can see${where} has ${names.length > 1 ? "all of the fields" : "a field"} ${names.map((n) => `\`${n.slice(0, 100)}\``).join(", ")}${has.length ? `: ${has.join("; ")}` : ""}`);
    }
    this.tell(those);
    /** What's asked for of `c`'s fields, or what's wrong with it. */
    const askedOf = (c: Collection): { asked: [string, FieldValue][] } | { problem: string } => {
      const asked: [string, FieldValue][] = [];
      for (const [name, v] of Object.entries(args.fields)) {
        const def = defOf(c, name)!;
        const written = writtenAs(v);
        const read = written === null ? null : valueOf(def, def.type === "list" && typeof written === "string" ? [written] : written);
        if (!read || "problem" in read) return { problem: `\`fields.${name}\` ${read ? (read as { problem: string }).problem : "has no value to look for"}` };
        asked.push([name, read.value]);
      }
      return { asked };
    };
    const wanted = those.map((t) => ({ ...t, ...askedOf(t.collection) }));
    const usable = wanted.flatMap((w) => ("asked" in w ? [{ collection: w.collection, asked: w.asked }] : [])).sort((a, b) => a.collection.folder.localeCompare(b.collection.folder));
    if (!usable.length) throw new ToolError("invalid", (wanted[0] as { problem: string }).problem);
    const files = new Map<Page, Page>();
    const pages = visible.map((f) => {
      const p = served(repo, f);
      files.set(p, f);
      return p;
    });
    const rows = usable.flatMap(({ collection, asked }) => {
      const its = pages.filter((p) => {
        if (args.type && p.type !== args.type) return false;
        const shown = this.fieldsShown(p, who);
        return shown.collection === collection && asked.every(([name, v]) => shown.fields.some((f) => f.def.name === name && !f.invalid && isValue(f.value, v)));
      });
      const cited = (p: Page) => pageStatus(p, repo, this.now()).citable;
      return [...this.inCollectionOrder(its.filter(cited), collection, openingView(collection).sort, who), ...this.inCollectionOrder(its.filter((p) => !cited(p)), collection, { by: "title", down: false }, who)];
    });
    this.taintShown(rows, who);
    return {
      ...(args.path === undefined ? {} : { path: rel }),
      ...(args.type ? { type: args.type } : {}),
      fields: args.fields,
      pages: rows.map((p) => {
        const said = this.fieldsSaid(p, who); // that it matched says something of them, whether or not they're given
        const summary = this.summary(p, who, files.get(p));
        return summary.citable ? { ...summary, ...said } : summary;
      }),
    };
  }

  async stale(args: { owner_team?: string } = {}): Promise<{ pages: StaleEntry[] }> {
    const who = await this.identity.get();
    this.permit("stale", who);
    const repo = this.current();
    // As agents are answered: a draft's verified copy while its change waits, its dates and title.
    const files = visiblePages(repo, who);
    const shown = new Map(files.map((f) => [f.path, served(repo, f)]));
    const all = [...shown.values()];
    const entries = [...listStale(all, repo, this.now(), args.owner_team), ...listChanged(all, repo, this.now(), args.owner_team)];
    const pages = this.titled(entries, who, shown).map((e) =>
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
   * when pro loads beside the server. `collections`, for a new page's fields: those a page for everyone
   * says are there, which tells of no team. With `with_acl`, a team a new page is to be for, that team's too, as reading one of its pages would.
   */
  async uiCapabilities(opts: { pro?: string[]; proCommands?: readonly string[]; with_acl?: string } = {}) {
    const who = await this.identity.get();
    this.permit("ui_capabilities", who);
    const repo = this.current();
    const config = repo.config;
    // Owners the app can offer: teams of pages the caller sees, and the teams CODEOWNERS
    // names (it is part of the repository). Names only, never a page: nothing is tainted.
    const teams = [
      ...new Set([
        ...visiblePages(repo, who).map((p) => p.owner_team),
        // A guest hasn't the repository, and is told of no team but by a page.
        ...(who.guest ? [] : repo.codeowners.rules.flatMap((r) => r.owners.filter((o) => o.kind === "team" && o.org?.toLowerCase() === config.github.org).map((o) => o.team!.toLowerCase()))),
      ]),
    ].sort();
    // The write tools the policy lets this identity call (each also needs what follows).
    // A local mode tool isn't GitHub mode's to list (it isn't there).
    const allowed = [...WRITE_TOOLS].filter((t) => (!toolSpec(t)?.local || !config.github.repo) && !toolRefusal(config.policy, config.github.org, t, who)).sort();
    const writesOff =
      config.policy.writes === "disabled"
        ? "writes are disabled by policy (policy.writes in .knowledge/config.yaml)"
        : who.guest
        ? "guests read pages and comment on them: say in a comment what should change"
        : !config.github.repo
          ? who.mode === "local" && who.canWrite
            ? allowed.length === 0
              ? "the policy allows you none of the write tools"
              : null
            : "writes need github.repo in .knowledge/config.yaml and a GitHub token"
          : who.mode !== "github"
            ? "writes need github.repo in .knowledge/config.yaml and a GitHub token"
            : who.unconfirmed
            ? "GitHub can't be reached, so nothing can be changed until it answers"
            : !who.canWrite
            ? `your token has no push access to ${config.github.repo}`
            : allowed.length === 0
              ? "the policy allows you none of the write tools"
              : null;
    const team = opts.with_acl?.toLowerCase();
    const theirs = this.collectionsFor(who).filter((t) => team !== undefined && t.teams.some((acl) => acl.toLowerCase() === team));
    this.tell(theirs, team);
    const collections = this.collectionsFor(who).filter((t) => !t.teams.length || theirs.includes(t)).map((t) => t.collection);
    return {
      mode: who.mode,
      login: who.login,
      // What the app keeps a person's own lists by, on a team server: their login can become another's.
      ...(who.userId === undefined ? {} : { person: who.userId }),
      ...(who.guest ? { guest: who.guest.name, person: `guest-${who.guest.id}` } : {}),
      // For whoever writes a comment to know who reads it: what's on an internal page, a guest sees too.
      ...(config.policy.guests === "internal" ? { takes_guests: true as const } : {}),
      org: config.github.org,
      repo: config.github.repo ?? null,
      // The server a file's address is on, where that's a GitHub of their own.
      ...(githubHost(config) === "github.com" ? {} : { github_host: githubHost(config) }),
      // Where the pages are in the repository, so the app can place a page in the tree.
      knowledge_root: config.knowledge_root,
      writes: writesOff === null,
      // A guest changes no page, and has the one tool that writes a comment.
      write_tools: writesOff === null || who.guest ? allowed : [],
      teams,
      // Their own, whether or not one owns anything: who a page they write can be for.
      on_teams: [...who.teams].sort(),
      ...(collections.length ? { collections } : {}),
      ...(writesOff ? { writes_off: writesOff } : {}),
      pro: opts.pro ?? [],
      pro_commands: [...(opts.proCommands ?? [])],
    };
  }

  /**
   * Counts over the caller's visible pages, by team, with what is due soon, what is stale, what
   * changed recently, and the drafts (`draftsOwned`) and the longest pages (`longOwned`) the caller's teams own.
   * `list_limit` keeps a big repo's overview short: the first of each list, the most pressing
   * first, with `due_soon_total` and `stale_total`. Only the pages returned are named, so only
   * those taint the session; the counts above the lists name no page.
   *
   * By itself no list here taints: each holds only pages for everyone whose titles name no team's
   * page, and counts the rest (`…_others`), so opening the overview never stops a save. Each list's
   * `…_all` asks for every one the caller can see.
   */
  async uiOverview(args: { list_limit?: number; due_all?: boolean; stale_all?: boolean; recent_all?: boolean; drafts_all?: boolean; comments_all?: boolean; changed_all?: boolean; long_all?: boolean } = {}) {
    const who = await this.identity.get();
    this.permit("ui_overview", who);
    const { dates, why } = await this.changeDates();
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
    /** What of a list is shown unasked, by the page of each: the quiet ones, or `all` of them. */
    const quiet = <T>(xs: T[], pageOf: (x: T) => Page, all = false) => (all ? xs : xs.filter((x) => this.sameAudience(pageOf(x), ACL_INTERNAL, who)));
    const near = sla(pages, "due_soon").sort((a, b) => (a.s.due ?? "").localeCompare(b.s.due ?? ""));
    const dueSoon = quiet(near, (x) => x.page, args.due_all);
    const past = listStale(visible, repo, this.now());
    const changed = listChanged(visible, repo, this.now());
    // By path, as `titled` finds them: two pages can share an id.
    const entryPage = (e: StaleEntry) => repo.byPath.get(e.path)!;
    const pastListed = quiet(past, entryPage, args.stale_all);
    const changedListed = quiet(changed, entryPage, args.changed_all);
    const stale = [...pastListed, ...changedListed];
    const first = <T>(xs: T[]) => (args.list_limit === undefined ? xs : xs.slice(0, args.list_limit));
    const dueShown = first(dueSoon);
    const staleShown = first(stale);
    this.taintShown(dueShown.map((x) => x.page), who);
    const recent = this.recentlyChanged(visible, dates, who, args.recent_all === true, why ?? "");
    const drafts = this.draftsOwned(visible, dates, who, args.drafts_all === true, first);
    const comments = this.openComments(visible, who, args.comments_all === true, first);
    const long = this.longOwned(visible, who, args.long_all === true);
    return {
      as_of: formatDate(utcToday(this.now())),
      totals: { ...tally(pages), draft: pages.filter((x) => x.s.status === "draft").length, deprecated: pages.filter((x) => x.s.status === "deprecated").length },
      teams: [...new Set(pages.map((x) => x.s.owner_team))].sort().map((team) => ({ team, ...tally(pages.filter((x) => x.s.owner_team === team)) })),
      due_soon: dueShown.map((x) => x.s),
      stale: this.titled(who.guest ? staleShown.map((e) => (e.reason === "unowned" ? { ...e, detail: "its owner isn't settled" } : e)) : staleShown, who),
      due_soon_total: dueSoon.length,
      due_soon_others: near.length - dueSoon.length,
      stale_total: stale.length,
      stale_others: past.length - pastListed.length,
      changed_others: changed.length - changedListed.length,
      ...recent,
      ...drafts,
      ...comments,
      ...long,
      // Files under the knowledge root that aren't valid pages, which nothing here serves: a
      // count only, of every audience, never a path or a name (the owner's call, 2026-11-12;
      // anyone this server answers can read the repository's files anyway, but a guest, who isn't told). It's what
      // loadRepo walked, so exactly what `docsworth lint` lists as frontmatter errors; like
      // every page and lint since the first loader, it skips dot-directories (walkMarkdown).
      ...(who.guest ? {} : { skipped_files: repo.invalid.length }),
    };
  }

  /**
   * A page as `read` shows it, with `links`: the repo path and id of each visible page it
   * links to, so the app can route those links. Taints the session with the page and those.
   * `all`: the pages that replace it are named whichever team they're for (`replacements`).
   */
  async uiPage(args: { id: string; all?: boolean }) {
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
      ...this.truthField(page, who),
      ...(page.truthProblem ? { truth_problem: true } : {}),
      ...this.fieldsForApp(page, who),
      ...this.versionField(page, who),
    };
    // Local mode, with a change waiting on the page: the version agents are answered from, and the change.
    const copy = repo.verified?.get(page);
    const links = this.linksShown(page, page, who, repo, shown);
    // The pages it replaces are named beside its text (`supersedes`), so they taint as its links do.
    this.nameOwn(page, who, [], this.replacesShown(page, who, repo));
    const replaced_by = this.replacements(page, who, args.all === true);
    const verified = copy ? { verified: this.waitingChange(repo, page, copy, who) } : {};
    // Last, with all this answer shows: the teams whose pages this session has seen, for which a
    // change to this page would be refused. The app says so on opening the editor, not at Save.
    const blocked = this.taintFor(page.id).filter((acl) => acl !== page.acl);
    return { ...shown, links, replaced_by, ...verified, ...(this.mayVerify(page, who) ? { can_verify: true as const } : {}), ...(blocked.length ? { blocked_by: blocked } : {}) };
  }

  /**
   * Would `verify` take `page` from `who`, as far as is known without asking GitHub: they're on its team,
   * may write here and by policy, and it isn't retired. For the app to put Verify in sight. `verify` checks
   * each of these again as it runs, live, and the text they read besides.
   */
  private mayVerify(page: Page, who: Identity): boolean {
    const { config } = this.repo;
    const mode = config.github.repo ? "github" : "local";
    if (page.status === "deprecated" || !who.teams.has(page.owner_team.toLowerCase())) return false;
    return who.mode === mode && who.canWrite && this.team?.serverCanWrite !== false && !toolRefusal(config.policy, config.github.org, "verify", who);
  }

  /**
   * Which version of `page` this is: verify takes it back, and refuses another. In local mode it's
   * the file and its attachments (an agent can add one to a draft without changing the file); on
   * GitHub, the file's blob. A watched page has changed when it differs.
   *
   * A guest's is of what they're shown. A blob's name is made of the whole file, so with the rest of the page in hand it would
   * confirm a guess at what's hidden in it, and at no cost: nothing is asked here.
   */
  private versionField(page: Page, who: Identity): { version?: string } {
    if (!page.blob) return {};
    if (who.guest) {
      const text = (t: unknown) => (typeof t === "string" ? this.pageText(page, who, t) : null);
      const shown = [this.titleOf(page, who), text(page.description), this.pageText(page, who), text(page.source_of_truth), page.status, page.owner_team, page.last_verified, page.applies_to ?? [], this.fieldsSaid(page, who)];
      return { version: createHash("sha256").update(JSON.stringify(shown)).digest("hex").slice(0, 40) };
    }
    return page.blob ? { version: this.localMode() ? pageVersion(this.root, page.path, page.blob) : page.blob } : {};
  }

  /**
   * The change waiting on `page` (local mode): its verified version (`copy`, what agents are answered
   * from) before and the file after, each shown as ui_history shows a side, against the pages as
   * they are now, and tainting as one does. `version` is the copy's, which discard takes back with
   * the page's. A side gives its sources as a count, so `sources_changed` says whether a pin moved.
   * `citable` and `gate_reason` are agents' answer from the copy (past its review date, say).
   */
  private waitingChange(repo: Repo, page: Page, copy: Page, who: Identity) {
    const side = (v: Page) => this.versionShown(repo, page, who, v, [repo], () => [repo], [], [], []);
    const change = { before: side(copy), after: side(page) };
    // The copy taints as the page does: with its own audience, which may have been narrower, and,
    // as the page's own text, with what it names. ui_page has done the same for the file.
    this.taint([copy]);
    const text = (t: string) => this.pageText(page, who, t);
    this.linksShown(page, copy, who, repo, { content: text(copy.body), title: text(copy.title), description: typeof copy.description === "string" ? text(copy.description) : null, ...this.truthField(copy, who) });
    this.nameOwn(page, who, [], this.replacesShown(copy, who, repo));
    this.fieldsSaid(copy, who);
    const gate = pageStatus(copy, repo, this.now());
    return {
      last_verified: copy.last_verified,
      version: copy.blob!,
      citable: gate.citable,
      ...(gate.citable ? {} : { gate_reason: gate.gate_reason }),
      change,
      sources_changed: pinsOf(copy) !== pinsOf(page),
    };
  }

  /** The pages `page` says it replaces, of those `who` can see. */
  private replacesShown(page: Page, who: Identity, repo: Repo): Page[] {
    return (page.supersedes ?? []).flatMap((id) => repo.byId.get(id) ?? []).filter((p) => canSee(p, who));
  }

  /**
   * The visible pages `shown` (what the caller is shown of `text`, a version of `page`: the
   * checkout's, or a PR head's) links to, by path, and the taint of all it names. ui_page's and
   * ui_pr_page's, so the two can't drift.
   */
  private linksShown(page: Page, text: Pick<Page, "path" | "body" | "title" | "description" | "source_of_truth" | "acl">, who: Identity, repo: Repo, shown: { content: string; title: string; description: string | null; source_of_truth?: string | null }): Record<string, string> {
    // The links in what the caller is shown: redaction can drop a whole line, and a link to
    // a visible page on it with it, which then names nothing and taints nothing. The loader's
    // links, and CommonMark's (link text with brackets in it, say): every page either names is
    // linked, and taints, as before.
    const linked = this.pagesAt(page, [...extractLinks(shown.content), ...pagePaths(pageLinks(shown.content))], who, repo);
    // The body and the description can name a team's page in forms those collectors don't read
    // (an HTML anchor, an absolute URL), and the title and the description get no routes at
    // all: the app shows them as text. Redaction reads every form, so ask it.
    this.nameOwn(page, who, [[text.body, shown.content], [text.title, shown.title], ...(typeof text.description === "string" ? [[text.description, shown.description!] as const] : []), ...(text.source_of_truth !== undefined ? [[text.source_of_truth, shown.source_of_truth!] as const] : [])], linked);
    return Object.fromEntries(linked.map((p) => [p.path, p.id]));
  }

  /** The other pages `who` can see at the paths `links`, as `page`'s text writes them, name. */
  private pagesAt(page: Pick<Page, "path">, links: readonly string[], who: Identity, repo: Repo): Page[] {
    const linked = new Set<Page>();
    for (const link of new Set(links)) {
      const target = repo.byPath.get(resolveLink(page.path, link));
      if (target && target !== page && canSee(target, who)) linked.add(target);
    }
    return [...linked];
  }

  /**
   * What page `id`'s text, as the caller is shown it, points at: the pages it links to, the
   * attachments ui_attachment would serve of it, and the other sites' hosts, with how many links
   * each has. As ui_backlinks does, only pages (and attachments beside pages) that are internal or
   * for this page's audience without `all`; `others` counts the rest. An attachment that isn't
   * there, or is beside a page the caller can't see, is left out without a word, as ui_attachment
   * answers both alike. Each page has its description, for a link's preview (this answers to the policy `read`, as
   * the page does), but, without `all`, not one that names another team's page.
   */
  async uiLinksOut(args: { id: string; all?: boolean }) {
    const who = await this.identity.get();
    this.permit("ui_links_out", who);
    const page = this.resolve(args.id, who);
    const repo = this.repo;
    const text = this.pageText(page, who);
    const dests = pageLinks(text);

    // Only the links a reader sees: the loader's scan reads one in a code span too.
    const linked = this.pagesAt(page, pagePaths(dests), who, repo);
    const pages = args.all ? linked : linked.filter((p) => this.sameAudience(p, page.acl, who));
    const rows = pages.map((p) => {
      const d = this.descriptionOf(p, who);
      return { page: p, ...(args.all || this.namesOnly(d.teams, page.acl) ? d : { description: null, teams: [] }) };
    });

    // Each file once, however often and however written; the text decides how many are looked for.
    const named = new Set<string>();
    const kr = repo.config.knowledge_root.replace(/\/+$/, "");
    const files: { name: string; src: string; size: number; beside: Page[] }[] = [];
    let cut = false;
    for (const src of new Set(dests)) {
      const path = this.attachmentPath(page, src);
      if (!path || named.has(path)) continue;
      if ((cut = named.size === ATTACHMENTS_LISTED)) break;
      const beside = this.besideOf(path, who);
      named.add(path);
      const size = beside && servableSize(this.root, kr, path);
      if (beside && size !== null) files.push({ name: posix.basename(path), src, size, beside });
    }
    const quiet = (p: Page) => p.acl === ACL_INTERNAL || p.acl.toLowerCase() === page.acl.toLowerCase();
    const attachments = args.all ? files : files.filter((f) => f.beside.every(quiet));

    const web = new Map<string, number>();
    for (const d of dests) {
      const host = /^https?:/i.test(d) && URL.canParse(d) ? new URL(d).host : "";
      if (host) web.set(host, (web.get(host) ?? 0) + 1);
    }

    // Its text names what it names in forms the collectors don't read: taint as ui_page does.
    this.taint([page, ...attachments.flatMap((f) => f.beside)]);
    this.nameOwn(page, who, [[page.body, text]]);
    this.taintShown(pages, who);
    this.taint(rows.flatMap((r) => r.teams));
    return {
      pages: rows.map((r) => ({ ...this.summary(r.page, who), ...(r.description === null ? {} : { description: r.description }) })).sort((a, b) => a.title.localeCompare(b.title)),
      attachments: attachments.map(({ name, src, size }) => ({ name, src, size })),
      ...(cut ? { attachments_cut: true as const } : {}),
      web: [...web].map(([host, links]) => ({ host, links })).sort((a, b) => b.links - a.links || a.host.localeCompare(b.host)),
      others: linked.length - pages.length + files.length - attachments.length,
    };
  }

  /**
   * The first RELATED_SHOWN pages related to page `id`, by `relatedPages`' rule, those with most in
   * common first, each with why: the labels both carry and how many links they have in common.
   * Without `all`, only pages that are internal or for this page's audience are read at all, as
   * results or as what links them; `others` is how many of the first few over every visible page
   * that leaves out.
   */
  async uiRelated(args: { id: string; all?: boolean }) {
    const who = await this.identity.get();
    this.permit("ui_related", who);
    const page = this.resolve(args.id, who);
    const repo = this.repo;
    const visible = visiblePages(repo, who);
    const first = (pool: readonly Page[]) =>
      relatedPages(page, pool, repo)
        .sort((a, b) => b.labels.length + b.via.length - a.labels.length - a.via.length || this.titleOf(a.page, who).localeCompare(this.titleOf(b.page, who)))
        .slice(0, RELATED_SHOWN);
    // The rest is added to what's shown without asking, never in its place: a wider pool ranks, and counts a list's links, otherwise.
    const near = first(visible.filter((p) => this.sameAudience(p, page.acl, who)));
    const rest = first(visible).filter((r) => !near.some((n) => n.page === r.page));
    const shown = args.all ? [...near, ...rest] : near;
    this.taint([page, ...shown.flatMap((r) => r.via)]);
    this.taintShown(shown.map((r) => r.page), who);
    return {
      pages: shown.map((r) => ({ ...this.summary(r.page, who), labels: r.labels, links: r.via.length })),
      others: args.all ? 0 : rest.length,
    };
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
    // Before GitHub is asked anything: a guest has no pull request, and each ask would spend what everyone's identity is checked with.
    if (args.pr_number !== undefined && who.guest) throw notFound();
    if (args.pr_number !== undefined) return this.prAttachment(page, who, src, args.pr_number, notFound);
    // Nothing the page doesn't show the caller: a destination in its text as they're shown it.
    const { path, type, beside } = this.attachmentTarget(page, this.pageText(page, who), src, who, notFound);
    const bytes = readAttachment(this.root, repo.config.knowledge_root.replace(/\/+$/, ""), path);
    if (bytes === null) throw notFound();
    return this.attachmentAnswer(page, src, path, type, bytes === "too big" ? null : bytes, beside);
  }

  /**
   * The file `src` names for `page`, by `text` (the page as the caller is shown it): a destination
   * the text holds, of an allowed type, in no dot-directory below the knowledge root (the loader
   * skips them; the root itself may be one, `.docs`), beside no page the caller can't see or that
   * didn't load. Any of that wrong is `notFound`, the same as no file.
   */
  private attachmentTarget(page: Page, text: string, src: string, who: Identity, notFound: () => ToolError) {
    const path = pageLinks(text).includes(src) ? this.attachmentPath(page, src) : null;
    const beside = path && this.besideOf(path, who);
    if (!path || !beside) throw notFound();
    return { path, type: typeOfPath(path)!, beside };
  }

  /** The path under the knowledge root, of an allowed type and in no dot-directory, that `src` names on `page`; else null. */
  private attachmentPath(page: Page, src: string): string | null {
    if (!src || EXTERNAL.test(src)) return null;
    const path = resolveLink(page.path, linkPath(src));
    const root = this.repo.config.knowledge_root.replace(/\/+$/, "");
    // Under the root is checked where the file is read (readAttachment; at a PR head, the same here).
    if (!typeOfPath(path) || !path.startsWith(`${root}/`) || path.slice(root.length + 1).split("/").some((seg) => seg === "" || seg.startsWith("."))) return null;
    return path;
  }

  /** The pages the file at `path` sits beside; null when `who` can't see one, or one failed to load (it has no ACL to trust). */
  private besideOf(path: string, who: Identity): Page[] | null {
    const beside = besidePages(this.repo, path);
    return beside.unreadable || beside.pages.some((p) => !canSee(p, who)) ? null : beside.pages;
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
    return this.attachmentAnswer(page, src, path, type, bytes, beside);
  }

  /** Where `page` says its truth lives, for the web app: null where it doesn't. A link that names a page `who` can't see is as redaction leaves it, and said to be. */
  private truthField(page: Page, who: Identity): { source_of_truth: string | null; truth_redacted?: true } {
    const value = page.source_of_truth;
    if (value === undefined) return { source_of_truth: null };
    const shown = this.pageText(page, who, value);
    return { source_of_truth: shown, ...(shown === value ? {} : { truth_redacted: true as const }) };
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
    const shown = { content: this.pageText(head, who), title: this.pageText(head, who, head.title), description, ...this.truthField(head, who) };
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
      ...this.fieldsForApp(head, who),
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
   * The team's own page templates, for Capture. The same for everyone, since each names only what
   * everyone can see, so offering them taints nothing. Read from the disk as it is now. `links`: the
   * path and id of each page a template links to, as ui_page gives a page's, for the preview.
   */
  async uiTemplates() {
    this.permit("ui_templates", await this.identity.get());
    const repo = this.current();
    const templates = this.templatesNow(repo);
    return { templates: templates.map((t) => ({ ...t, links: Object.fromEntries(this.pagesAt(t, pagePaths(pageLinks(t.body)), ANYONE, repo).map((p) => [p.path, p.id])) })) };
  }

  /**
   * The text of a copy (`body`), its links written for where a new page of `type` in `dir` lands:
   * until it's sent they're written from `path`, where its source was when it was read (it may have
   * moved since). As a move writes them, with nothing moved. It answers with the text it's given, and
   * reads no page.
   */
  async uiCopyLinks(args: { path: string; type: NewPageType; dir?: string; body: string }) {
    this.permit("ui_copy_links", await this.identity.get());
    if (args.body.length > DRAFT_MAX_CHARS) throw new ToolError("invalid", `\`body\` is over ${DRAFT_MAX_CHARS / 1024} KB`);
    // Its name isn't known yet, and a service's names its folder: one no file can have, so no link is into it.
    const to = newPagePath(this.repo.config.knowledge_root, args.type, args.dir, "\0");
    if (to === null) throw this.badDir();
    const r = rewriteLinks(args.body, args.path, to, new Map());
    if ("refused" in r)
      throw new ToolError("invalid", `the link to \`${r.refused.dest.slice(0, 300)}\` can't be written from the copy's folder: take it out, or keep the copy in ${posix.dirname(args.path)}/`);
    return { body: r.body };
  }

  /** A new page's `dir` that would leave the knowledge root. */
  private badDir(): ToolError {
    return new ToolError("invalid", `\`dir\` must be a relative path under ${this.repo.config.knowledge_root}/ without . or .. segments`);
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

  /** `page`'s description as `who` is shown it, or null where it has none, and the teams whose pages it names there. */
  private descriptionOf(page: Page, who: Identity): { description: string | null; teams: { acl: string }[] } {
    if (!page.description) return { description: null, teams: [] };
    const description = this.pageText(page, who, page.description);
    return { description, teams: this.teamsNamed(page, who, page.description, description) };
  }

  /** Can text that names `teams`' pages be shown beside an `acl` page without tainting any more than that page does? */
  private namesOnly(teams: readonly { acl: string }[], acl: string): boolean {
    return teams.every((t) => t.acl.toLowerCase() === acl.toLowerCase());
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
   * Internal pages taint nothing, so this list doesn't stop a tab from editing.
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
    const { shown, total, others } = this.draftsWhere(visible, dates, who, all, first, (p) => who.teams.has(p.owner_team.toLowerCase()));
    return { drafts: shown.map((d) => d.row), drafts_total: total, drafts_others: others };
  }

  /**
   * The longest of the long pages the caller's teams own, for someone to shorten: not a retired one, or a record, which says what was so
   * on its day. By `draftsOwned`'s rule for what's listed unasked. Asked for all, a team's come beside everyone's, and none takes another's place:
   * what's counted here is what asking shows.
   */
  private longOwned(visible: Page[], who: Identity, all: boolean) {
    const own = visible.filter((p) => p.status !== "deprecated" && who.teams.has(p.owner_team.toLowerCase()) && !isRecord({ path: p.path, page: p }));
    const quiet = new Set(own.filter((p) => this.sameAudience(p, ACL_INTERNAL, who)));
    const others = this.longest(own.filter((p) => !quiet.has(p)));
    const shown = [...this.longest([...quiet]).slice(0, LONG_SHOWN), ...(all ? others : [])].sort(byWords);
    this.taintShown(shown.map((x) => x.page), who);
    return {
      long: shown.map(({ page, words }) => ({ ...this.summary(page, who), words })),
      long_others: all ? 0 : others.length,
    };
  }

  /**
   * Those of `pages` over LONG_PAGE words, the longest first, among the LONG_READ with the most text: only those are read, once a load. By
   * their text as someone on no team is shown it, so that a length says nothing of what a page hides.
   */
  private longest(pages: Page[]): { page: Page; words: number }[] {
    const { openBodies, lengths } = this.loaded;
    // In bytes: a character that's a word of its own (Han, kana) has three, about half of an English word's.
    const size = (p: Page) => Buffer.byteLength(openBodies.get(p)!);
    const wordsOf = (p: Page) => {
      const words = lengths.get(p) ?? shownWords(openBodies.get(p)!);
      lengths.set(p, words);
      return words;
    };
    return pages
      .map((page) => ({ page, bytes: size(page) }))
      .filter((x) => x.bytes > LONG_PAGE) // a word has one at least
      .sort((a, b) => b.bytes - a.bytes)
      .slice(0, LONG_READ)
      .map(({ page }) => ({ page, words: wordsOf(page) }))
      .filter((x) => x.words > LONG_PAGE)
      .sort(byWords);
  }

  /** The visible drafts `keep` keeps, in `draftsOwned`'s order and by its rule for what's listed unasked. Taints with those shown. */
  private draftsWhere(visible: Page[], dates: Map<string, string> | null, who: Identity, all: boolean, first: <T>(xs: T[]) => T[], keep: (p: Page) => boolean) {
    const changed = (p: Page) => dates?.get(p.path);
    const mine = visible
      .filter((p) => p.status === "draft" && keep(p))
      .sort((a, b) => (changed(b) ?? "").localeCompare(changed(a) ?? "") || this.titleOf(a, who).localeCompare(this.titleOf(b, who)) || a.path.localeCompare(b.path));
    const listed = all ? mine : mine.filter((p) => this.sameAudience(p, ACL_INTERNAL, who));
    const shown = first(listed);
    this.taintShown(shown, who);
    return {
      shown: shown.map((page) => {
        const date = changed(page);
        return { page, row: { ...this.summary(page, who), ...(date ? { changed: date } : {}) } };
      }),
      total: listed.length,
      others: mine.length - listed.length,
    };
  }

  /** `commentContext` for `file`, page's comments, asked of each text once a load: a page is looked at again and again while its comments are fetched, and by the overview. */
  private commentsOf(file: CommentsFile, page: Page, reader: Identity): CommentContext {
    const kept = this.loaded.commentTexts.get(file) ?? new Map<string, CommentContext>();
    this.loaded.commentTexts.set(file, kept);
    const key = audience(reader);
    const ctx = kept.get(key) ?? commentContext(this.repo, this.mirror, page, reader);
    kept.set(key, ctx);
    return { ...ctx, who: reader }; // its texts are an audience's; whose comment is whose isn't
  }

  /**
   * The comments on `pages` (visible ones) a list is made from, for `who`: each page's open threads, and
   * those written in or resolved `since`, as they may see all of them and as they're shown them unasked: the page last
   * written on first, after those with a problem reported in the list of open ones. Unasked is nothing of a page that isn't everyone's: its name would taint.
   *
   * Up to so much work, since anyone with push can fill the branch, and everyone this process serves waits
   * meanwhile. How much is reckoned by what they're shown alone: were it by what's written, a list cut
   * short would tell of comments, or of a text, they can't see. So a text that isn't shown counts as the
   * longest there is, and one longer than Docsworth writes isn't read, and is as one that isn't shown.
   */
  private threadsOver(pages: Page[], who: Identity, since?: number) {
    const slug = this.repo.config.github.repo ?? null;
    const reader = commentReader(who);
    const byId = new Map(pages.map((p) => [p.id, p]));
    const store = this.loader.comments;
    const { files, short: unread } = store.readAll((id) => byId.has(id), slug);
    store.refresh(slug);
    const newest = (file: CommentsFile) => file.comments.reduce((at, c) => Math.max(at, Date.parse(c.at)), 0);
    // In the list of open threads (no `since`), a page with a report open to everyone is read first. A team's own
    // report puts it nowhere: which rows are left would tell of it, in a tab that nothing taints.
    const reported = (page: Page, file: CommentsFile) => since === undefined && this.sameAudience(page, ACL_INTERNAL, who) && openProblems(file, ACL_INTERNAL).length > 0;
    const waiting = [...files]
      .map(([id, file]) => ({ page: byId.get(id)!, file, some: openTo(file, byId.get(id)!.acl, reader, since), reported: reported(byId.get(id)!, file) }))
      .filter((f) => f.some.comments.length)
      .sort((a, b) => Number(b.reported) - Number(a.reported) || newest(b.some) - newest(a.some) || a.page.path.localeCompare(b.page.path));
    let left = this.commentsWork;
    let short = unread;
    const read: { page: Page; full: CommentsView; quiet: CommentsView; ctx: CommentContext }[] = [];
    for (const { page, file, some } of waiting) {
      if (some.comments.length * OPEN_COMMENT_WORK > left) {
        short = true;
        continue;
      }
      const known = this.commentsOf(file, page, reader);
      const ctx = { ...known, shown: (text: string) => (text.length > COMMENT_MAX ? null : known.shown(text)) };
      const full = viewComments(some, ctx, true);
      left -= costOf(full, OPEN_COMMENT_WORK, COMMENT_MAX);
      read.push({ page, full, quiet: this.sameAudience(page, ACL_INTERNAL, who) ? viewComments(some, ctx, false) : { threads: [], others: 0, audiences: [] }, ctx });
    }
    return { read, short, checking: store.state().checking };
  }

  /**
   * The pages with an open thread, those with an open problem report first, then the last written in: how
   * many are open, how many of them report a problem and how long the first has waited, and who wrote last. No comment's text. Without `all`, only internal pages', counting only comments that add nothing
   * to them, so the landing page taints nothing; `open_comments_others` counts the open threads left
   * out. A deprecated page's leave the list. Whoever the policy refuses `read` gets none.
   */
  private openComments(visible: Page[], who: Identity, all: boolean, first: <T>(xs: T[]) => T[]) {
    const { config } = this.repo;
    if (toolRefusal(config.policy, config.github.org, "ui_comments", who)) return { open_comments: [], open_comments_total: 0, open_comments_others: 0 };
    const { read, short, checking } = this.threadsOver(visible.filter((p) => p.status !== "deprecated"), who);
    let others = 0;
    const rows: { page: Page; open: number; problems: string[]; last: { by: string; at: string }; audiences: string[] }[] = [];
    for (const { page, full, quiet } of read) {
      const shown = all ? full : quiet;
      const listed = new Set(shown.threads.filter((t) => t.open).map((t) => t.id));
      others += full.threads.filter((t) => t.open && !listed.has(t.id)).length;
      const open = shown.threads.filter((t) => t.open);
      if (!open.length) continue;
      const last = open.flatMap((t) => [t, ...t.replies]).reduce((a, b) => (b.deleted || (!a.deleted && a.at >= b.at) ? a : b));
      rows.push({ page, open: open.length, problems: open.flatMap((t) => (t.problem ? [t.open_since ?? t.at] : [])).sort(), last: { by: last.by, at: last.at }, audiences: shown.audiences });
    }
    rows.sort((a, b) => Number(b.problems.length > 0) - Number(a.problems.length > 0) || b.last.at.localeCompare(a.last.at) || a.page.path.localeCompare(b.page.path));
    const kept = first(rows);
    this.taintShown(kept.map((r) => r.page), who);
    this.taint(kept.flatMap((r) => r.audiences.map((acl) => ({ acl }))));
    return {
      open_comments: kept.map((r) => ({ ...this.summary(r.page, who), open: r.open, ...(r.problems.length ? { problems: r.problems.length, problems_waiting: waiting({ day: r.problems[0]!.slice(0, 10) }, r.page, this.now()) } : {}), last: r.last })),
      open_comments_total: rows.length,
      open_comments_others: others,
      // Some couldn't be read, or were more than are, so the list may be missing pages.
      ...(short ? { open_comments_short: true as const } : {}),
      ...(short && checking ? { open_comments_checking: true as const } : {}),
    };
  }

  /**
   * The comments that are for the caller (`forYou`), by page, the newest first, over the pages they can
   * see: no comment's text. Without `all`, only what may be drawn unasked, by `openComments`' rule, which
   * taints nothing; the rest are their marks alone (`others`), for a browser to say how many it hasn't
   * shown. Which it has, only the browser knows. It asks GitHub nothing, and starts a fetch as
   * `uiComments` does.
   */
  async uiForYou(args: { all?: boolean } = {}) {
    const who = await this.identity.get();
    this.permit("ui_for_you", who);
    const visible = visiblePages(this.current(), who);
    const now = this.now();
    const { read, short, checking } = this.threadsOver(visible, who, now.getTime() - RESOLVED_FOR_MS);
    const others: string[] = [];
    const rows: { page: Page; items: ForYou[]; audiences: string[] }[] = [];
    for (const { page, full, quiet, ctx } of read) {
      const theirs = page.status !== "deprecated" && who.teams.has(page.owner_team.toLowerCase());
      const [whole, unasked] = [full, quiet].map((v) => forYou(v.threads, who, theirs, now, ctx.mentions)) as [ForYou[], ForYou[]];
      const less = (a: ForYou[], b: ForYou[]) => a.filter((i) => !b.some((o) => o.id === i.id));
      // All of it holds what was drawn unasked too, which the app has counted: a thread that a team of theirs alone has resolved.
      const items = args.all ? [...whole, ...less(unasked, whole).map((i) => ({ ...i, resolved: true as const }))] : unasked;
      if (!args.all) others.push(...less(whole, unasked).map((i) => i.mark));
      if (items.length) rows.push({ page, items: items.sort((a, b) => b.at.localeCompare(a.at)), audiences: (args.all ? full : quiet).audiences });
    }
    rows.sort((a, b) => b.items[0]!.at.localeCompare(a.items[0]!.at) || a.page.path.localeCompare(b.page.path));
    this.taintShown(rows.map((r) => r.page), who);
    this.taint(rows.flatMap((r) => r.audiences.map((acl) => ({ acl }))));
    return {
      pages: rows.map((r) => ({ ...this.summary(r.page, who), items: r.items })),
      others: others.sort(),
      // Some couldn't be read, or were more than are, so something may be missing.
      ...(short ? { short: true as const } : {}),
      ...(checking ? { checking: true as const } : {}),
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
    const { rel, inDir, below } = this.inFolder(args.path, visiblePages(repo, who), repo);
    const quiet = (p: Page) => args.with_acl === undefined || p === pinned || this.sameAudience(p, args.with_acl, who);
    const kept = inDir.filter(quiet);
    const dirs = this.dirsShown(below, quiet, who);
    const index = folderIndex(kept);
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
   * One folder's visible pages, and each subfolder holding one, as `list` (a team-only folder isn't
   * revealed to others), with the pages below it. A folder with neither is `not_found`, whether it
   * holds hidden pages or was never there.
   */
  private inFolder(path: string | undefined, visible: Page[], repo: Repo): { rel: string; inDir: Page[]; below: Map<string, Page[]> } {
    const { rel, dir } = this.folder(path, repo);
    const inDir = visible.filter((p) => posix.dirname(p.path) === dir);
    const below = new Map<string, Page[]>();
    for (const p of visible)
      if (p.path.startsWith(`${dir}/`) && posix.dirname(p.path) !== dir) {
        const d = p.path.slice(dir.length + 1).split("/")[0]!;
        const ps = below.get(d);
        if (ps) ps.push(p);
        else below.set(d, [p]);
      }
    if (inDir.length === 0 && below.size === 0) throw new ToolError("not_found", `no directory \`${rel}\``);
    return { rel, inDir, below };
  }

  /**
   * The subfolders of `below` to list, by name. A folder's name comes from the pages in it, so
   * filtered, only those holding a page `quiet` keeps. One listed for a team's pages alone taints
   * with them, whoever asked: the server can't know the tab already read that audience (filtered,
   * it adds nothing to one that did).
   */
  private dirsShown(below: ReadonlyMap<string, Page[]>, quiet: (p: Page) => boolean, who: Identity): string[] {
    const dirs = [...below].filter(([, ps]) => ps.some(quiet)).map(([d]) => d).sort();
    for (const d of dirs) {
      const ps = below.get(d)!;
      if (!ps.some((p) => this.sameAudience(p, ACL_INTERNAL, who))) this.taint(ps.filter(quiet));
    }
    return dirs;
  }

  /**
   * A folder's page: its index page, its subfolders, and its other pages by title, each with its
   * description. The index is given wherever the caller can see it (opening the folder asks for it;
   * the app reads its text with `ui_page`). Of the rest, without `all`, only what adds nothing to
   * what the index's audience is: internal pages and that audience's, whose titles and descriptions
   * name no other team's page. `others` counts the pages and folders left out. A description is page
   * text, so one the policy refuses `read` gets none.
   *
   * A collection's folder gives its pages with their fields instead, at any depth (`collectionShown`). One that only a team's pages say
   * is there is a folder like any other until they're asked for, with `all`, unless its index is that team's.
   */
  async uiFolder(args: { path?: string; all?: boolean; limit?: number; view?: string; where?: Record<string, string> } = {}) {
    const who = await this.identity.get();
    this.permit("ui_folder", who);
    const repo = this.current();
    const { rel, inDir, below } = this.inFolder(args.path, visiblePages(repo, who), repo);
    const index = folderIndex(inDir);
    const acl = index?.acl ?? ACL_INTERNAL;
    const told = this.collectionsFor(who).find((t) => t.collection.folder === rel);
    if (told && (args.all || told.teams.every((t) => t === acl))) return this.collectionShown(told, args, who, repo, { rel, index, acl, below });
    const reads = !toolRefusal(repo.config.policy, repo.config.github.org, "ui_page", who);
    const rows = inDir
      .filter((p) => p !== index)
      .map((page) => ({ page, ...(reads ? this.descriptionOf(page, who) : { description: null, teams: [] }) }));
    const same = (p: Page) => args.all === true || this.sameAudience(p, acl, who);
    const kept = rows
      .filter((r) => same(r.page) && (args.all === true || this.namesOnly(r.teams, acl)))
      .sort((a, b) => this.titleOf(a.page, who).localeCompare(this.titleOf(b.page, who)) || a.page.path.localeCompare(b.page.path));
    const dirs = this.dirsShown(below, same, who);
    const shown = kept.slice(0, args.limit ?? FOLDER_SHOWN);
    this.taintShown([...(index ? [index] : []), ...shown.map((r) => r.page)], who);
    this.taint(shown.flatMap((r) => r.teams));
    return {
      path: rel,
      index: index ? this.summary(index, who) : null,
      pages: shown.map((r) => ({ ...this.summary(r.page, who), ...(r.description === null ? {} : { description: r.description }) })),
      total: kept.length,
      dirs: dirs.map((d) => (rel === "." ? d : `${rel}/${d}`)),
      others: rows.length - kept.length + (below.size - dirs.length),
    };
  }

  /**
   * `uiFolder` for a collection's folder: its pages as the table or board that `view` and `where` ask for (page-fields.ts), each with
   * its fields. Everything here goes by what the caller is shown of a value, never by what's written: a filter by that would say
   * whether a guess at a hidden page's name is right. `view` is what an address holds, and only names what the config does; `where` takes
   * the filters one can't hold, by values this answer offers (`values`), or any other as it's typed. `others` counts the pages left out whatever is asked for, so a
   * filter says nothing of a value to a tab that hasn't read it. With `all`, the order and the counts come from every one of them,
   * so all are noted, not only those returned.
   */
  private collectionShown(
    told: Told,
    args: { all?: boolean; limit?: number; view?: string; where?: Record<string, string> },
    who: Identity,
    repo: Repo,
    { rel, index, acl, below }: { rel: string; index: Page | undefined; acl: string; below: ReadonlyMap<string, Page[]> },
  ) {
    const { collection } = told;
    const view = viewOf(collection, args.view ?? "");
    const extra = Object.entries(args.where ?? {}).filter(([name]) => defOf(collection, name));
    const where: View["where"] = { ...view.where, ...Object.fromEntries(extra) };
    // And a README.md beside the index.md the folder opens with: in no collection, and in this folder all the same.
    const here = `${repo.config.knowledge_root}/${rel}`;
    const its = visiblePages(repo, who).filter((p) => ((c) => c === collection || (!c && p !== index && posix.dirname(p.path) === here))(this.fieldsShown(p, who).collection));
    const same = (p: Page) => args.all === true || this.sameAudience(p, acl, who);
    const kept = its.filter((p) => same(p) && (args.all === true || this.fieldsShown(p, who).teams.every((t) => t.toLowerCase() === acl.toLowerCase())));
    const valueOn = (p: Page, name: string) => this.fieldsShown(p, who).fields.find((f) => f.def.name === name && !f.invalid)?.value;
    const texts = (v: FieldValue | undefined): readonly string[] => (v === undefined ? [] : Array.isArray(v) ? v : [String(v)]);
    // As it's typed, but for a number's spelling: `95.0` is 95.
    const sought = Object.entries(where).map(([name, asked]) => [name, ((read) => (read && "value" in read ? String(read.value) : asked))(valueOf(defOf(collection, name)!, asked))] as const);
    const matching = kept.filter((p) => sought.every(([name, asked]) => texts(valueOn(p, name)).includes(asked)));
    const ordered = this.inCollectionOrder(matching, collection, view.sort, who);

    const by = view.group === null ? null : defOf(collection, view.group)!;
    const groups = by && [...by.options!, null].map((option) => ({ option, pages: [] as Page[] }));
    if (groups) {
      const of = new Map(groups.map((g) => [g.option, g.pages]));
      for (const p of ordered) of.get((valueOn(p, by!.name) as string | undefined) ?? null)!.push(p);
      if (!groups.at(-1)!.pages.length) groups.pop(); // none that say nothing of it
    }
    const shown = groups ? groups.flatMap((g) => g.pages.slice(0, BOARD_SHOWN)) : ordered.slice(0, args.limit ?? FOLDER_SHOWN);
    // What a filter can be by, beyond what the config declares: the values of a field that has few. One of any other is typed.
    const values: Record<string, string[]> = {};
    const typed: string[] = [];
    for (const def of collection.fields) {
      if (choicesOf(def).length) continue;
      const there = [...new Set(kept.flatMap((p) => texts(valueOn(p, def.name))))];
      const offered = there.length <= VALUES_OFFERED ? there.filter((v) => v.length <= MAX_OPTION) : [];
      if (offered.length) values[def.name] = offered.sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
      if (offered.length < there.length) typed.push(def.name);
    }

    const dirs = this.dirsShown(below, same, who);
    this.tell([told]);
    this.taintShown([...(index ? [index] : []), ...(args.all ? kept : shown)], who);
    if (args.all) for (const p of kept) this.fieldsSaid(p, who);
    return {
      path: rel,
      index: index ? this.summary(index, who) : null,
      collection,
      view: { ...view, where },
      ...(groups ? { groups: groups.map((g) => ({ option: g.option, total: g.pages.length })) } : {}),
      ...(Object.keys(values).length ? { values } : {}),
      ...(typed.length ? { typed } : {}),
      pages: shown.map((p): PageSummary & Pick<ReadPage, "fields" | "invalid_fields"> & { description?: undefined } => ({ ...this.summary(p, who), ...this.fieldsSaid(p, who) })),
      total: matching.length,
      dirs: dirs.map((d) => `${rel}/${d}`),
      others: its.length - kept.length + (below.size - dirs.length),
    };
  }

  /**
   * The open tasks across the caller's visible pages: the unticked boxes the page view draws, read
   * from each page as the caller is shown it, the page last changed first. A deprecated page's are
   * left out. They're page text, so they taint as their page does. Without `all`, only pages whose
   * reading would add nothing: internal, with a title, a description and a text that name no team's
   * page; `others` counts the pages left out.
   *
   * What a page's tasks are is kept for the load. A call reads TASKS_WORK of text it hasn't before,
   * and at least a page; `unread` counts the pages left, which the next call goes on with.
   */
  async uiTasks(args: { all?: boolean; limit?: number } = {}) {
    const who = await this.identity.get();
    this.permit("ui_tasks", who);
    const { dates } = await this.changeDates();
    // The look at the repo after the last await, as uiOverview's.
    const repo = this.current();
    this.permit("ui_tasks", who);
    const pages = visiblePages(repo, who).filter((p) => p.status !== "deprecated" && mayHoldTask(p.body));
    const read: Kind<OpenTask>["read"] = (shown, title) => {
      const { tasks, ...rest } = openTasks(shown, title);
      return { items: tasks, ...rest };
    };
    const today = formatDate(utcToday(this.now()));
    const late = (t: OpenTask) => t.due !== undefined && t.due < today;
    const { rows, ...counts } = this.across(pages, who, dates, { kept: this.loaded.tasks, read, late }, args, TASKS_A_PAGE);
    return { pages: rows.map(({ n, items, ...row }) => ({ ...row, open: n, tasks: items })), ...counts };
  }

  /**
   * The links that lead to no page the caller can see, on the pages their teams own: the places each page's
   * text, as they're shown it, reads `[restricted page]`, with the words around them. A page they can't see
   * and one that isn't there read the same there, so they do here. As `uiTasks` in all else: the page
   * last changed first, no deprecated page, what's listed without `all`, the taint, and `unread`.
   */
  async uiDeadLinks(args: { all?: boolean; limit?: number } = {}) {
    const who = await this.identity.get();
    this.permit("ui_dead_links", who);
    const { dates } = await this.changeDates();
    // The look at the repo after the last await, as uiOverview's.
    const repo = this.current();
    this.permit("ui_dead_links", who);
    const pages = visiblePages(repo, who).filter((p) => p.status !== "deprecated" && who.teams.has(p.owner_team.toLowerCase()));
    const read: Kind<DeadLink>["read"] = (shown, title) => {
      const { links, ...rest } = deadLinks(shown, title);
      return { items: links, ...rest };
    };
    const { rows, ...counts } = this.across(pages, who, dates, { kept: this.loaded.deadLinks, read }, args, LINKS_A_PAGE);
    return { pages: rows.map(({ n, items, ...row }) => ({ ...row, links: n, places: items })), ...counts };
  }

  /**
   * Which of `paths`, repo paths, are no page the caller can see, for whoever is typing links to them. Only the
   * pages they can see are looked among, so a hidden page, one that isn't there and one that didn't load are
   * one answer. `others`: how many are pages of an audience that isn't everyone's or `with_acl`, whose
   * readers a link to one shows nothing; a count, as every list gives of what it leaves out. The rest taint.
   */
  async uiLinkCheck(args: { paths: string[]; with_acl?: string }) {
    const who = await this.identity.get();
    this.permit("ui_link_check", who);
    const repo = this.current();
    const acl = args.with_acl?.toLowerCase();
    const none: string[] = [];
    let others = 0;
    for (const path of new Set(args.paths)) {
      const page = repo.byPath.get(path);
      if (!page || !canSee(page, who)) none.push(path);
      else if (page.acl === ACL_INTERNAL || page.acl.toLowerCase() === acl) this.taint([page]);
      else others++;
    }
    return { none, others };
  }

  /**
   * The things of one `kind` across `pages`, by page, the last changed first, for `uiTasks` and `uiDeadLinks`. They're page
   * text, so they taint as their page does. Without `all`, only pages whose reading would add nothing: internal,
   * with a title, a description and a text that name no team's page; `others` counts the pages left out. A row has the
   * first `each` things, how many there are (`n`), and the headings the app links them by. What's `late` goes first, on its
   * page and with its page, of the pages looked through so far.
   */
  private across<T extends { text: string; heading: number }>(pages: Page[], who: Identity, dates: Map<string, string> | null, kind: Kind<T>, args: { all?: boolean; limit?: number }, each: number) {
    const changed = (p: Page) => dates?.get(p.path);
    pages.sort((a, b) => (changed(b) ?? "").localeCompare(changed(a) ?? "") || a.path.localeCompare(b.path));
    let work = 0;
    let unread = 0;
    const found: { page: Page; its: Found<T> }[] = [];
    for (const page of pages) {
      const its = this.foundIn(page, who, kind, work < TASKS_WORK, (n) => (work += n));
      if (!its) unread++;
      else if (its.items.length) found.push({ page, its });
    }
    const late = kind.late ?? (() => false);
    const lateFirst = <X>(all: readonly X[], is: (x: X) => boolean) => [...all.filter(is), ...all.filter((x) => !is(x))];
    const open = args.all ? found : found.filter(({ page, its }) => this.sameAudience(page, ACL_INTERNAL, who) && its.teams.length === 0);
    const listed = lateFirst(open, ({ its }) => its.items.some(late));
    const shown = listed.slice(0, args.limit ?? LIST_SHOWN);
    this.taintShown(shown.map((r) => r.page), who);
    this.taint(shown.flatMap((r) => r.its.teams.map((acl) => ({ acl }))));
    return {
      rows: shown.map(({ page, its }) => {
        const date = changed(page);
        const items = lateFirst(its.items, late).slice(0, each).map((t) => {
          // The page view gives an h2–h6 an id; the app makes it from the headings through it.
          const linked = t.heading >= 0 && t.heading < MAX_LINKED_HEADINGS && its.levels[t.heading]! >= 2;
          return { text: t.text, ...(linked ? { heading: t.heading } : {}), ...(late(t) ? { late: true as const } : {}) };
        });
        const last = Math.max(-1, ...items.map((t) => t.heading ?? -1));
        return { ...this.summary(page, who), ...(date ? { changed: date } : {}), n: its.items.length, items, headings: its.headings.slice(0, last + 1) };
      }),
      total: listed.length,
      others: found.length - listed.length,
      unread,
    };
  }

  /** What `page` holds of a kind as `who` is shown it, kept per load and audience like `titleOf`; null if it'd have to be read and `may` is false. `spent` hears of the text read. */
  private foundIn<T>(page: Page, who: Identity, kind: Kind<T>, may: boolean, spent: (chars: number) => void): Found<T> | null {
    const key = audience(who);
    let known = kind.kept.get(key);
    if (!known) kind.kept.set(key, (known = new WeakMap()));
    const kept = known.get(page);
    if (kept || !may) return kept ?? null;
    const shown = this.pageText(page, who);
    const found = kind.read(shown, this.titleOf(page, who));
    spent(page.body.length);
    let teams: string[] = [];
    if (found.items.length && who.teams.size) {
      // What ui_page taints with beyond the page and its title (linksShown): one redaction a team.
      const text = page.description;
      const named = [...this.teamsNamed(page, who, page.body, shown), ...(text ? this.teamsNamed(page, who, text, this.pageText(page, who, text)) : [])];
      teams = [...new Set(named.map((t) => t.acl))];
      spent(page.body.length * who.teams.size);
    }
    const its: Found<T> = found.items.length ? { ...found, teams } : NONE;
    known.set(page, its);
    return its;
  }

  /**
   * The visible pages, for the app's index: filtered, sorted, and each with the date git last
   * changed it. Only the pages returned are named, so only those taint; `teams` counts every
   * team's visible pages and names none.
   */
  async uiPages(args: { type?: PageType; owner_team?: string; applies_to?: string; status?: string; path?: string; sort?: string; limit?: number } = {}) {
    const who = await this.identity.get();
    this.permit("ui_pages", who);
    if (args.type !== undefined && !PAGE_TYPES.includes(args.type)) throw new ToolError("invalid", `unknown type \`${args.type}\``);
    if (args.status !== undefined && !UI_STATUSES.includes(args.status)) throw new ToolError("invalid", `unknown status \`${args.status}\``);
    if (args.sort !== undefined && !UI_SORTS.includes(args.sort)) throw new ToolError("invalid", `unknown sort \`${args.sort}\``);
    const { dates, why } = await this.changeDates();
    // The look at the repo after the last await.
    const repo = this.current();
    this.permit("ui_pages", who);
    const visible = visiblePages(repo, who);
    const matches = this.matching({ ...args, folder: args.path }, repo);
    const status = (p: Page) => {
      const s = pageStatus(p, repo, this.now());
      if (args.status === "overdue" || args.status === "due_soon") return p.status !== "deprecated" && s.sla.state === args.status;
      return !args.status || p.status === args.status;
    };
    const chosen = visible.filter((p) => matches(p) && status(p));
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

  /** The filters the index and people's search share: each exact, and a folder with all that's below it. */
  private matching(args: { type?: PageType; owner_team?: string; applies_to?: string; folder?: string }, repo: Repo): (p: Page) => boolean {
    const where = args.folder === undefined ? null : this.folder(args.folder, repo);
    return (p) =>
      (!args.type || p.type === args.type) &&
      (!args.owner_team || p.owner_team === args.owner_team) &&
      (!args.applies_to || (p.applies_to ?? []).includes(args.applies_to)) &&
      (!where || where.rel === "." || p.path.startsWith(`${where.dir}/`));
  }

  /**
   * What the app's filters offer: the visible pages' labels, each with how many pages carry it, the
   * folders they're in (filters.ts), and why there are no change dates, if there are none. Unless `all`, only
   * internal pages are read, so a view that asks by itself taints nothing; `others` counts what that
   * leaves out of each. It taints with every page read: a label or a folder's name is theirs.
   */
  async uiFilters(args: { all?: boolean } = {}) {
    const who = await this.identity.get();
    this.permit("ui_filters", who);
    const { why } = await this.changeDates();
    // The look at the repo after the last await.
    const repo = this.current();
    this.permit("ui_filters", who);
    const visible = visiblePages(repo, who);
    const read = args.all ? visible : visible.filter((p) => p.acl === ACL_INTERNAL);
    this.taint(read);
    const offered = (pages: Page[]) => ({ labels: labelCounts(pages), folders: foldersOf(pages, repo.config.knowledge_root) });
    const { labels, folders } = offered(read);
    const every = offered(visible);
    return {
      labels: [...labels].map(([label, pages]) => ({ label, pages })).sort((a, b) => a.label.localeCompare(b.label)),
      folders: [...folders].sort(),
      others: { labels: every.labels.size - labels.size, folders: every.folders.size - folders.size },
      ...(why === null ? {} : { changed_why: why }),
    };
  }

  /**
   * The titles and paths of `ids`, the pages this browser kept (recent, starred, watched), or of every
   * page, for the tree's filter. Only the visible ones: an id the caller can't see and one that never
   * was are both absent, and nothing says so. `with_acl` and `current` are `ui_tree`'s, with `others`
   * counting the visible pages they leave out. `changes` adds when git last changed each page, and
   * its version as `ui_page` gives it, which is how a watched page is known to have changed.
   */
  async uiTitles(args: { ids?: string[]; with_acl?: string; current?: string; changes?: boolean } = {}) {
    const who = await this.identity.get();
    this.permit("ui_titles", who);
    const dates = args.changes ? await pageDates(await this.history(), this.root, this.current().config.knowledge_root) : null;
    // The look at the repo after the last await.
    const repo = this.current();
    this.permit("ui_titles", who);
    const pinned = args.current === undefined ? null : this.resolve(args.current, who);
    const wanted = args.ids && new Set(args.ids);
    const found = visiblePages(repo, who).filter((p) => !wanted || wanted.has(p.id));
    const kept = found.filter((p) => args.with_acl === undefined || p === pinned || this.sameAudience(p, args.with_acl, who));
    this.taintShown(kept, who);
    return {
      pages: kept.map((p) => ({
        id: p.id,
        title: this.titleOf(p, who),
        path: p.path,
        ...(args.changes ? { changed: dates?.get(p.path) ?? null, ...this.versionField(p, who) } : {}),
      })),
      others: found.length - kept.length,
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
   * What people wrote under page `id`, as the caller may see it (`viewComments`), from the clone and
   * this server's own writes, or the folder. It asks GitHub nothing: a fetch starts in the background,
   * so asking again soon may show more (`checking`). A file or branch that couldn't be read is said to
   * be (`unread`), never shown as no comments. Taints with the page and all that's shown.
   *
   * A thread on words of the page has them as the caller's own view of it has them, and nothing of
   * what was stored: words that aren't there may be edited away, or a link's the caller can't see, and
   * the two read the same.
   */
  async uiComments(args: { id: string; all?: boolean }) {
    const who = await this.identity.get();
    this.permit("ui_comments", who);
    return (await this.stable("ui_comments", args.id, who, async (page) => this.commentsFor(page, who, args.all === true))).out;
  }

  private async commentsFor(page: Page, who: Identity, all: boolean) {
    const repo = this.repo;
    const slug = repo.config.github.repo ?? null;
    const store = this.loader.comments;
    const read = store.read(page.id, slug);
    store.refresh(slug);
    const file = ("unread" in read ? null : read.file) ?? noComments(page.id);
    const view = viewComments(file, { ...this.commentsOf(file, page, commentReader(who)), find: this.finder(page, who) }, all);
    this.taint([page, ...view.audiences.map((acl) => ({ acl }))]);
    // Words of the page's text: they may name a team's page, as ui_page's do, and taint as they do.
    if (view.threads.some((t) => t.on && "words" in t.on)) this.nameOwn(page, who, [[page.body, this.pageText(page, who)]]);
    const links = view.threads.flatMap((t) => [t, ...t.replies]).flatMap((c) => (c.text ? [...extractLinks(c.text), ...pagePaths(pageLinks(c.text))] : []));
    const answer = {
      id: page.id,
      // What a link in a comment is read from: the page's own place.
      path: page.path,
      threads: view.threads,
      others: view.others,
      links: Object.fromEntries(this.pagesAt(page, links, who, repo).map((p) => [p.path, p.id])),
      ...("unread" in read ? { unread: read.unread } : {}),
      ...(slug ? store.state() : {}),
      ...this.followedField(page, who),
    };
    if (!view.versions) return answer;
    const left = await this.commitsThatLeft(page, who, new Set(view.versions.values()));
    return {
      ...answer,
      threads: view.threads.map((t) => {
        const at = left.get(view.versions!.get(t.id) ?? "");
        return at ? { ...t, on: { gone: true as const, at } } : t;
      }),
    };
  }

  /** Who followed `page`, and it worked, as `who` may be shown it beside the page (`viewFollowed`): absent for no one. */
  private followedField(page: Page, who: Identity): { followed?: FollowedView } {
    const file = this.loader.comments.followed(page.id, this.repo.config.github.repo ?? null);
    const followed = file && viewFollowed(file, page, who);
    return followed ? { followed } : {};
  }

  /**
   * The caller followed page `id` as they have it on screen (`version`), and it worked; or, with `undo`, they take that back. It lands as a
   * comment does, with no pull request and under the same policy and limit, in a file of its own beside them. No page's status, date or
   * answer to an agent comes of it.
   */
  async uiFollowed(args: { id: string; version: string; undo?: boolean }) {
    const wait = this.team?.takeComment() ?? 0;
    if (wait) throw new ToolError("unavailable", `that's ${COMMENTS_A_MINUTE} comments in a minute, the most one person can make here; try again in ${wait} s`);
    const { who, page, lander } = await this.writeContext("ui_followed", args.id);
    if (args.version !== this.versionField(page, who).version) throw new ToolError("unavailable", `\`${page.id}\` changed since you opened it, so what you followed isn't what it says now; reload it`);
    const by = authorOf(who);
    if (!by) throw new ToolError("forbidden", "GitHub didn't say which account this is, so it can't say that it followed a page");
    const day = formatDate(utcToday(this.now()));
    const store = this.loader.comments;
    let done: FollowedFile | null = null;
    const apply = (file: FollowedFile | null): FollowedFile => {
      if (!file) throw new ToolError("unavailable", `who followed \`${page.id}\` can't be read, and Docsworth won't write over it; a newer Docsworth may have written it`);
      const next = marked(file, page, by, day, args.undo);
      done = next ?? file;
      if (!next) throw new AlreadyThere(); // said today already, or nothing to take back
      return next;
    };
    const answer = (landed: object) => ({ id: page.id, followed: viewFollowed(done!, page, who), ...landed });
    if (!(lander instanceof GitHubLander)) {
      try {
        await folderWrite(this.root, this.repo.config, who.login!, async () => {
          if (!samePage(readRegular(join(this.root, page.path))?.bytes?.toString("utf8"), page)) throw stalePage(page, lander);
          store.writeFollowedLocal(page.id, apply(store.followedUnread(page.id) ? null : (store.followed(page.id, null) ?? noMarks(page.id))));
        });
      } catch (err) {
        if (err instanceof AlreadyThere) return answer({});
        if (err instanceof LocalCommentsRefusal) throw new ToolError("unavailable", err.message);
        landingError(err);
      }
      return answer({ applied: true as const, path: `${LOCAL_COMMENTS}/${FOLLOWED_DIR}/${page.id}.json` });
    }
    const { gh, repo: slug } = lander;
    const defaults = await this.stillThere(page, lander);
    return store.inTurn(async () => {
      let at: string | null = null;
      try {
        const { commit } = await writeBranchFile(gh, {
          repo: slug,
          defaults,
          kind: "followed",
          id: page.id,
          content: (existing, head) => {
            at = head;
            return serializeFollowed(apply(existing ? parseFollowed(existing, page.id) : noMarks(page.id)));
          },
          message: withCredit(`followed(${page.id})${args.undo ? ": taken back" : ""}`, lander.trailers()),
          says: {
            isDefault: `${COMMENTS_BRANCH} is this repository's default branch: this is kept only on a branch of Docsworth's own`,
            moving: "others kept writing there meanwhile; try again",
            uncertain: "this may or may not have been saved: GitHub didn't say. Look again in a minute before trying once more",
          },
        });
        store.rememberFollowed(page.id, done!, commit);
        return answer({ commit });
      } catch (err) {
        if (err instanceof AlreadyThere) {
          // Said from another browser, or through another server, which this one's clone may not have yet: it's shown as it is on GitHub.
          if (at) store.rememberFollowed(page.id, done!, at);
          return answer({});
        }
        if (err instanceof WriteError) throw new ToolError("unavailable", err.message);
        throw err;
      } finally {
        store.refresh(slug);
      }
    });
  }

  /** `page` as the caller sees it is still the default branch's: its id, owner and audience. Gives every name that branch goes by, GitHub's read now: Docsworth's own are never it. */
  private async stillThere(page: Page, lander: GitHubLander): Promise<string[]> {
    const { gh, repo: slug, base } = lander;
    const defaults = [...new Set([base, (await gh.getRepo(slug)).default_branch])];
    const head = await gh.getBranchSha(slug, base);
    const there = await gh.getFile(slug, page.path, head).then(decodeContent, (err: unknown) => (err instanceof GitHubError && err.status === 404 ? undefined : Promise.reject(err)));
    if (!samePage(there, page)) throw stalePage(page, lander);
    return defaults;
  }

  /** `page` as the page view shows it to `who`, to look for a comment's words in: the text ui_page gives, less the title line the view shows apart. */
  private wordsOn(page: Page, who: Identity) {
    const content = this.pageText(page, who);
    const line = titleLine(content, this.titleOf(page, who));
    return searched(plainText(line === null ? content : content.slice(line.length), " "));
  }

  /** Finds words in `page` as `who` is shown it, and cuts them from there. The page is read once, if anything's looked for. */
  private finder(page: Page, who: Identity): (on: Words) => Words | null {
    const effort = { left: EFFORT };
    let text: ReturnType<typeof searched> | undefined;
    return (on) => {
      const place = findWords((text ??= this.wordsOn(page, who)), on, effort);
      return place === null || place === "several" ? null : wordsAt(text.text, place.start, place.end);
    };
  }

  /** For each of `blobs`, versions of `page`'s file, the newest commit that left it so, of those its history lists `who` (who may ask for it: it answers to the policy ui_comments does); none where git can't say. It reads what ui_history does at most: HISTORY_WINDOW commits, whatever versions a comments file names. */
  private async commitsThatLeft(page: Page, who: Identity, blobs: ReadonlySet<string>): Promise<Map<string, string>> {
    try {
      const git = await this.history();
      const at = await checkoutOf(git, this.root);
      const log = at && (await this.pageLog(git, page, at.head));
      if (!log) return new Map();
      const { window } = await this.listed(git, page, who, log, (w) => [...blobs].every((b) => w.some((c) => c.after === b)));
      return new Map(window.flatMap((c) => (c.after && blobs.has(c.after) ? [[c.after, c.sha] as const] : [])).reverse());
    } catch {
      return new Map(); // a link less, not a page's comments
    }
  }

  /**
   * The words of `page` the caller chose, as they're stored: found in their own view of it and cut from
   * there, whatever the browser sent. Refused where that view hasn't them, or can't tell which are meant.
   */
  private wordsChosen(page: Page, who: Identity, on: Words & { version: string }): StoredComment["on"] {
    const refuse = (why: string, code: "invalid" | "unavailable" = "invalid") => new ToolError(code, `${why}, or comment on the page instead`);
    if (!page.blob || on.version !== this.versionField(page, who).version) throw refuse("the page has changed since you chose those words: reload it and choose them again", "unavailable");
    const text = this.wordsOn(page, who);
    const place = findWords(text, on, { left: EFFORT });
    if (place === "several") throw refuse("those words are on the page more than once, with the same text around them: choose more of it");
    if (!place) throw refuse("those words aren't on the page as you see it: choose others");
    const words = wordsAt(text.text, place.start, place.end);
    if (words.exact.length > WORDS_MAX) throw refuse(`a comment is on at most ${WORDS_MAX} characters of a page, and those are ${words.exact.length}: choose fewer`);
    if (touches(text.text, RESTRICTED, place)) throw refuse(`those words run into \`${RESTRICTED}\`, where someone who can see that link reads something else: choose the words beside it`);
    return { version: page.blob, ...words };
  }

  /**
   * One change to page `id`'s comments, by the caller: added, edited, deleted, resolved or reopened
   * (`applyComment`, which says whose each is). It lands with no PR, as a verification record does:
   * one commit on COMMENTS_BRANCH that changes the page's one file, never the default branch; or, in
   * local mode, the page's file in `.knowledge/comments/`. The change is made to the file as it is
   * when written, at each try.
   *
   * The page must still be the one the caller sees here (id, owner, audience) at the default branch's
   * head, or on disk: a stale checkout can't let its former owner delete comments, or file one under
   * an audience it no longer has. Text is held to the taint check every write of text is. A delete, a
   * resolve and a reopen carry none, as a verify doesn't: held to it, one written while the page was a
   * team's could never be taken back once the page is everyone's, since seeing it taints the tab.
   *
   * `on`, for a new thread: words of the page it's on, with what's around them, and the version of the
   * page they were read in (ui_page's). What's kept is the server's own reading of them (`wordsChosen`).
   * `problem`, for a new thread too: it reports a problem with the page.
   */
  async uiComment(args: CommentArgs) {
    const { action } = args;
    const invalid = (why: string) => new ToolError("invalid", why);
    const words = action === "add" || action === "edit";
    const text = words ? this.commentText(args.text, "comment", COMMENT_MAX) : undefined;
    if (!words && args.text !== undefined) throw invalid(`\`${action}\` takes no \`text\``);
    if (action === "add" ? args.comment !== undefined || args.seen !== undefined : args.comment === undefined || args.seen === undefined || args.reply_to !== undefined)
      throw invalid(action === "add" ? "`add` takes `text`, `reply_to`, `on` and `problem` alone" : `\`${action}\` needs \`comment\` and \`seen\`, as \`ui_comments\` gave them, and no \`reply_to\``);
    if (args.on !== undefined && (action !== "add" || args.reply_to !== undefined)) throw invalid("only a new thread is on words of the page: a reply is where its thread is, and an edit doesn't move it");
    if (args.problem && (action !== "add" || args.reply_to !== undefined)) throw invalid("only a new thread reports a problem: a reply is its thread's, and an edit doesn't change what it is");
    const { done, landed } = await this.changeComments("ui_comment", "comment", { ...args, text });
    return { id: args.id, action, comment: done.comment, ...landed };
  }

  /**
   * An agent's report of a problem with page `id`, for the person it works for: a new thread on the page,
   * marked as one and as an agent's, held to all a comment is. Where they reported it in the same words and
   * that's still open, nothing is written, and the answer is the first's (`already_reported`).
   */
  async reportProblem(args: { id: string; text: string }) {
    const text = this.commentText(args.text, "report", REPORT_MAX);
    const { page, done, landed } = await this.changeComments("report_problem", "report", { id: args.id, action: "add", text, problem: true, agent: true });
    const said = done.first ?? done.file.comments.find((c) => c.id === done.comment)!;
    const team = this.teamList([page.owner_team]);
    return {
      id: page.id,
      comment: done.comment,
      reported_at: said.at,
      ...(done.first ? { already_reported: true as const } : {}),
      ...(landed && "commit" in landed ? landed : {}),
      message: `${done.first ? `The user reported this already, on ${said.at.slice(0, 10)}, and it's still open, so nothing was added.` : "Reported, under the user's name."} ${team}, who own the page, see it in the web app and in \`docsworth stale\`. It stays open until someone resolves it in the web app. The page itself is as it was.`,
    };
  }

  /** `text` as a comment keeps it: line ends made one kind, blank lines before it and space after it dropped. Refused where it's empty, too long, or holds what stands for a hidden link. */
  private commentText(text: string | undefined, what: "comment" | "report", most: number): string {
    const kept = (text ?? "").replace(/\r\n?/g, "\n").replace(/^(?:[ \t]*\n)+/, "").trimEnd();
    if (!kept) throw new ToolError("invalid", `a ${what} needs some text`);
    if (kept.length > most) throw new ToolError("invalid", `a ${what} is at most ${most} characters, and this one is ${kept.length}`);
    if (kept.includes(RESTRICTED)) throw new ToolError("invalid", `a ${what} can't hold \`${RESTRICTED}\`, which stands in place of a link someone can't see`);
    return kept;
  }

  /** The change `args` asks for, checked and made: `uiComment`'s and `reportProblem`'s, so the two can't come to differ in what they refuse. */
  private async changeComments(tool: "ui_comment" | "report_problem", what: "comment" | "report", args: CommentArgs & { agent?: true }) {
    const { action, text } = args;
    // Before GitHub is asked anything, who's calling included.
    const wait = this.team?.takeComment() ?? 0;
    if (wait) throw new ToolError("unavailable", `that's ${COMMENTS_A_MINUTE} comments in a minute, the most one person can make here; try again in ${wait} s`);

    const { who, page, lander } = await this.writeContext(tool, args.id);
    if (text !== undefined) {
      this.refuseLeak(tool, page.acl, `${what} on pages with the same audience`, page.id);
      // A guest is shown nothing of a page that any other of its readers isn't, so there's nothing of it to keep from one.
      if (!who.guest) this.refuseShown(page, who, { texts: [text] });
    }
    // One look at the repo for all of it, whatever reloads meanwhile.
    const { repo, mirror } = this;
    const named = (text: string) => {
      // Hidden from its author, not there, or not loading: one answer, given before anything looks for the page.
      // A path written out, with no link, is refused only where a page is there, which someone with push could look up anyway. A
      // guest couldn't: so theirs is asked of the pages they can see, as if there were no others, and is then only words.
      const names = who.guest ? pagesNamed(text, page.path, onlyVisible(repo, who)) : textFor(repo, mirror, page.path, who, text) === text ? pagesNamed(text, page.path, repo) : null;
      if (!names) throw new ToolError("invalid", `one of this ${what}'s links names no page you can see: fix it or take it out`);
      return names;
    };
    const change: CommentChange =
      action === "add"
        ? {
            action,
            text: text!,
            names: named(text!),
            ...(args.reply_to === undefined ? {} : { reply_to: args.reply_to }),
            ...(args.on === undefined ? {} : { on: this.wordsChosen(page, who, args.on) }),
            ...(args.problem ? { problem: true } : {}),
            ...(args.agent ? { agent: true } : {}),
          }
        : action === "edit"
          ? { action, comment: args.comment!, seen: args.seen!, text: text!, names: named(text!) }
          : { action, comment: args.comment!, seen: args.seen! };
    const ctx = commentContext(repo, mirror, page, commentReader(who));
    const apply = (file: CommentsFile | null) => {
      if (!file) throw new ToolError("unavailable", `\`${page.id}\`'s comments file can't be read, and Docsworth won't write over it; a newer Docsworth may have written it`);
      try {
        return applyComment(file, change, ctx, this.now());
      } catch (err) {
        if (err instanceof CommentError) throw new ToolError(err.why === "changed" ? "unavailable" : err.why, err.message);
        throw err;
      }
    };
    return { page, ...(await (lander instanceof GitHubLander ? this.commentOnBranch(page, lander, apply) : this.commentInFolder(page, lander, who, apply))) };
  }

  /** `apply` made on the branch, and the commit it landed in: none where what it would add is there already (`first`). */
  private async commentOnBranch(page: Page, lander: GitHubLander, apply: ApplyComment): Promise<{ done: ReturnType<ApplyComment>; landed: { commit: string } | null }> {
    const { gh, repo: slug } = lander;
    const store = this.loader.comments;
    const defaults = await this.stillThere(page, lander);
    // One at a time in this server, each remembered as soon as it lands: the next builds on it.
    return store.inTurn(async () => {
      let done!: ReturnType<ApplyComment>;
      try {
        const { commit } = await writeBranchFile(gh, {
          repo: slug,
          defaults,
          kind: "comments",
          id: page.id,
          content: (existing, at) => {
            const file = existing ? parseComments(existing, page.id) : noComments(page.id);
            try {
              done = apply(file);
              if (done.first) throw new AlreadyThere(); // ends the write, with nothing made for it
            } catch (err) {
              // Refused over what someone wrote elsewhere: what's there is shown from now on, and not
              // when the next fetch brings it, or trying again would be refused the same way.
              if (file && at) store.remember(page.id, file, at);
              throw err;
            }
            return serializeComments(done.file);
          },
          // The page's id alone: a commit's message outlives a comment taken back.
          message: withCredit(`comment(${page.id})`, lander.trailers()),
          says: {
            isDefault: `${COMMENTS_BRANCH} is this repository's default branch: comments are kept only on a branch of their own`,
            moving: "other comments kept landing while this one was written; try again",
            uncertain: "this may or may not have been saved: GitHub didn't say. Look again in a minute before trying once more",
          },
        });
        store.remember(page.id, done.file, commit);
        return { done, landed: { commit } };
      } catch (err) {
        if (err instanceof AlreadyThere) return { done, landed: null };
        if (err instanceof WriteError) throw new ToolError("unavailable", err.message);
        throw err;
      } finally {
        store.refresh(slug);
      }
    });
  }

  /** The same in the folder, by the file it's in. */
  private async commentInFolder(page: Page, lander: Lander, who: Identity, apply: ApplyComment): Promise<{ done: ReturnType<ApplyComment>; landed: { applied: true; path: string } | null }> {
    const store = this.loader.comments;
    let done!: ReturnType<ApplyComment>;
    try {
      // Under the folder's lock, like every write to it. Its history keeps pages alone, so no comment.
      await folderWrite(this.root, this.repo.config, who.login!, async () => {
        if (!samePage(readRegular(join(this.root, page.path))?.bytes?.toString("utf8"), page)) throw stalePage(page, lander);
        const read = store.read(page.id, null);
        done = apply("unread" in read ? null : (read.file ?? noComments(page.id)));
        if (!done.first) store.writeLocal(page.id, done.file);
      });
    } catch (err) {
      if (err instanceof LocalCommentsRefusal) throw new ToolError("unavailable", err.message);
      landingError(err);
    }
    return { done, landed: done.first ? null : { applied: true, path: `${LOCAL_COMMENTS}/${page.id}.json` } };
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

  /** Git reads under way, by what they read. */
  private readonly reading = new Map<string, Promise<unknown>>();

  /**
   * `read`, or the same one already under way: a page view asks for its byline and its history at
   * once, and both read these. `key` names what's read exactly (a commit, blobs by their ids), so
   * whoever shares it gets what their own read would have given.
   */
  private sharedRead<T>(key: string, read: () => Promise<T>): Promise<T> {
    const under = this.reading.get(key) as Promise<T> | undefined;
    if (under) return under;
    const started = read().finally(() => this.reading.delete(key));
    this.reading.set(key, started);
    return started;
  }

  /** The newest HISTORY_WINDOW commits that changed `page`'s file, as of commit `head`; null where git can't say. */
  private pageLog(git: GitRunner, page: Page, head: string): Promise<FileCommit[] | null> {
    return this.sharedRead(`log ${head} ${page.path}`, () => fileLog(git, this.root, page.path, HISTORY_WINDOW, { range: head }));
  }

  /**
   * The commits of `log` that are this page's to show `who`, newest first: it stops at the first
   * whose version is another page, one they can't see, or the page for another audience than
   * today's (`cut`), since listing that version's commits would draw what its audience saw,
   * untainted. The versions are read a few at a time, and only until `enough`. `texts`: a hash of each
   * version's body, to tell which left it as it was.
   */
  private async listed(git: GitRunner, page: Page, who: Identity, log: readonly FileCommit[], enough: (window: readonly FileCommit[]) => boolean = () => false): Promise<{ window: FileCommit[]; texts: string[]; cut: boolean }> {
    const window: FileCommit[] = [];
    const texts: string[] = [];
    for (let at = 0; at < log.length && !enough(window); at += HISTORY_BATCH) {
      const batch = log.slice(at, at + HISTORY_BATCH);
      const blobs = batch.map((c) => c.after ?? c.before ?? "");
      const versions = await this.sharedRead(`blobs ${blobs.join(" ")}`, () => readBlobs(git, this.root, blobs, MAX_PAGE_BYTES));
      for (const c of batch) {
        const v = versionOf(page.path, versions.get(c.after ?? c.before ?? ""));
        if (!v || !isPage(v) || v.id !== page.id || !canSee(v, who) || v.acl.toLowerCase() !== page.acl.toLowerCase()) return { window, texts, cut: true };
        window.push(c);
        texts.push(hashOf(v.body));
      }
    }
    return { window, texts, cut: false };
  }

  /**
   * Who commit `c` is by: its author; in team mode, for a commit the server's account made, the
   * people it was made for (its trailers), never the account.
   */
  private peopleOf(c: FileCommit): string[] {
    if (this.team?.isServer(c)) return c.credits.filter((login) => login.toLowerCase() !== this.team!.serverLogin.toLowerCase()).map((login) => `@${login}`);
    return c.author ? [c.author] : [];
  }

  /** A commit as the app lists it. `merged`: its author merged the change, and may not have written it. `agent`: it says an agent wrote it. */
  private entry(c: FileCommit) {
    return { sha: c.sha, date: c.date, author: this.peopleOf(c).join(", "), ...(c.merge ? { merged: true as const } : {}), ...(c.agent ? { agent: true as const } : {}) };
  }

  /** The commits of `range` that are this page's to show `who`, on whichever branch each was written. */
  private async writers(git: GitRunner, page: Page, who: Identity, range: string) {
    return this.listed(git, page, who, (await this.sharedRead(`writers ${range} ${page.path}`, () => fileLog(git, this.root, page.path, HISTORY_WINDOW, { range, writers: true }))) ?? []);
  }

  /** The commits that merge `merge` brought, which say who wrote what it left; none where it left what neither side had. */
  private async brought(git: GitRunner, page: Page, who: Identity, merge: FileCommit): Promise<FileCommit[]> {
    return (await this.writers(git, page, who, `${merge.sha}^1..${merge.sha}`)).window.filter((c) => !c.merge);
  }

  /**
   * `commits`, a merge saying that an agent wrote what it left where a commit it brought does (its own, where it brought
   * none): an agent can merge what a person wrote. Past the first MERGES_READ, a merge says nothing.
   */
  private async withAgents(git: GitRunner, page: Page, who: Identity, commits: readonly FileCommit[]): Promise<FileCommit[]> {
    const read = new Set(commits.filter((c) => c.merge).slice(0, MERGES_READ));
    return Promise.all(
      commits.map(async (c) => {
        if (!c.merge) return c;
        const { agent: _, ...merge } = c;
        if (!read.has(c)) return merge;
        const brought = await this.brought(git, page, who, c);
        return (brought.length ? brought : [c]).some((by) => by.agent) ? { ...merge, agent: true as const } : merge;
      }),
    );
  }

  /**
   * What page `id`'s history says of it, for the byline: when it last changed and by whom, when it
   * was created, and who has changed it. Only what ui_history's list supports: `created` is null
   * unless the list reaches the commit that made the page, and `more_people` says the list was cut.
   */
  async uiByline(args: { id: string }) {
    const who = await this.identity.get();
    this.permit("ui_byline", who);
    const git = await this.history();
    const { page, out } = await this.stable("ui_byline", args.id, who, async (page) => {
      const at = await checkoutOf(git, this.root);
      const log = at && (await this.pageLog(git, page, at.head));
      if (!log) return { why: await noHistory(git, this.root) };
      const { window, texts, cut } = await this.listed(git, page, who, log);
      const newest = window[0];
      if (!newest) return { changed: null, created: null, people: [], more_people: cut, uncommitted: false };
      const oldest = window[window.length - 1]!;
      // A merge names who merged it, so who wrote what is read from the commits on the branches, and
      // from those this list covers alone: a branch can reach back past where it stops.
      const all = window.some((c) => c.merge) ? await this.writers(git, page, who, oldest.root ? at.head : `${oldest.sha}^1..${at.head}`) : { window, cut: false };
      // What a merge left is its maker's own only where no commit it brought changed the page.
      const last = newest.merge ? await this.brought(git, page, who, newest) : [];
      const wrote: FileCommit[] = [];
      let merges = 0;
      for (const c of all.window) {
        // Past the first few it goes unnamed, and there may be more people than are named.
        if (c.merge && ++merges > MERGES_READ) continue;
        if (!c.merge || !(c.sha === newest.sha ? last : await this.brought(git, page, who, c)).length) wrote.push(c);
      }
      const full = window.length === HISTORY_WINDOW;
      const by = last.length ? last : [newest];
      const created = cut || full ? null : await this.createdIn(git, page, oldest);
      // The file on disk isn't the newest commit's: by blob, then by git, which knows the
      // checkout's line endings. A store was just made to match the disk, unless it says otherwise.
      const uncommitted = page.blob !== newest.after && (git.store ? Boolean(git.note) : (await changedPaths(git, this.root, at.head, page.path))?.size !== 0);
      const agent = by.some((c) => c.agent);
      const wroteText = agent || (uncommitted && hashOf(page.body) !== texts[0]) ? null : this.textBefore(window, texts, created !== null);
      const text = wroteText && (await this.withAgents(git, page, who, [wroteText]))[0]!;
      return {
        changed: { date: newest.date, by: this.peopleIn(by), ...(agent ? { agent: true as const } : {}) },
        // Said where the last change doesn't say it: a page an agent wrote is most often verified next, by a person.
        ...(text?.agent ? { text_by_agent: text.date } : {}),
        created,
        people: this.peopleIn(wrote),
        more_people: cut || full || all.cut || all.window.length === HISTORY_WINDOW || merges > MERGES_READ,
        uncommitted,
      };
    });
    this.taint([page]);
    return "why" in out ? { checked: false as const, why: String(out.why) } : { checked: true as const, ...out };
  }

  /**
   * Of a page's changes, the one that wrote its text as it is, where the newest left that as it was. Null where the newest
   * wrote it, where the list ends first, and where the file came from another path, its text most likely with it: it's
   * the first here only if it `created` the page.
   */
  private textBefore(window: readonly FileCommit[], texts: readonly string[], created: boolean): FileCommit | null {
    const i = texts.findIndex((text, n) => text !== texts[n + 1]);
    return i > 0 && (i === window.length - 1 ? created : window[i]!.before !== null) ? window[i]! : null;
  }

  /** The people of `commits`, newest first, each name once; a snapshot of an outside edit is nobody's. */
  private peopleIn(commits: readonly FileCommit[]): string[] {
    return [...new Set(commits.filter((c) => c.author !== OUTSIDE).flatMap((c) => this.peopleOf(c)))];
  }

  /**
   * The date `oldest`, the first commit of `page`'s whole list, created it; null where it didn't:
   * it changed a file already there, it's a folder's first snapshot (which holds pages of any
   * age), or it took a page with this id from another path, so the page was moved here.
   */
  private async createdIn(git: GitRunner, page: Page, oldest: FileCommit): Promise<string | null> {
    if (oldest.before !== null || (git.store && oldest.root)) return null;
    if (oldest.root) return oldest.date;
    const were = await replacedIn(git, this.root, oldest.sha, this.repo.config.knowledge_root);
    if (!were || were.length > HISTORY_OVERLAY_MAX) return null;
    const texts = await readBlobs(git, this.root, were, MAX_PAGE_BYTES);
    // One that can't be read can't say it wasn't this page.
    return were.every((blob) => texts.has(blob) && versionOf(page.path, texts.get(blob))?.id !== page.id) ? oldest.date : null;
  }

  /**
   * Page `id`'s history: the commits that changed its file, newest first, each a date, an author
   * and a sha, never a subject (a subject can name a page the reader can't see). The list stops
   * where an older version is another page, one the reader can't see, or the page for another
   * audience than today's. Instead of the list, of the newest HISTORY_WINDOW commits it would hold:
   *  - with `commit`, that change's two sides;
   *  - with `from` as well, the page as `from` left it, and as `commit` did;
   *  - with `at`, the page as `at` left it, and where its links lead now; and, for a restore, the
   *    page's version today, the links that lead nowhere or elsewhere now, and whether the caller
   *    isn't shown all of it, today's page says the same, or it has changes no commit holds.
   */
  async uiHistory(args: { id: string; commit?: string; from?: string; at?: string; limit?: number }) {
    const { who, page, out, git, limit } = await this.readHistory(args);
    if ("why" in out) return { checked: false, commits: [], more: false, why: String(out.why) };
    if ("read" in out && out.read) {
      const [first, second] = out.read.shown;
      // A view of its own, not a panel on the page: where the page is, and for whom, for its sidebar.
      const where = { path: page.path, acl: page.acl };
      if (args.at !== undefined) {
        const broken = first!.broken();
        return {
          checked: true,
          commit: this.entry(out.commit!),
          version: first!.side,
          links: first!.links,
          attachments: first!.attachments,
          broken: broken.links,
          ...(broken.cut ? { broken_cut: true as const } : {}),
          ...(first!.whole ? {} : { redacted: true as const }),
          ...(first!.same ? { same: true as const } : {}),
          ...(out.read.uncommitted ? { uncommitted: true as const } : {}),
          // What a restore takes back, which a guest has no use for, and whose name would confirm a guess (`versionField`).
          ...(page.blob && !who.guest ? { now: this.versionNow(page, page.blob) } : {}),
          ...where,
        };
      }
      return { checked: true, before: first!.side, after: second!.side, ...(args.from !== undefined ? where : {}) };
    }
    // The hidden store keeps no attachment over the limit: say which of this page's it doesn't, from
    // the page's own `.assets/` as it is now (never a snapshot's list, which may name another's).
    const dir = assetsDir(page.path);
    const leftOut = git.store ? oversizedIn(this.root, dir).filter((rel) => ownsAttachment(page.path, `${dir}/${rel}`)) : [];
    return {
      checked: true,
      commits: out.window.slice(0, limit).map((c) => this.entry(c)),
      more: out.window.length > limit || out.full,
      ...(leftOut.length ? { left_out: leftOut } : {}),
      ...(git.note ? { note: git.note } : {}),
    };
  }

  /** `page`'s version with its file as `blob`: what ui_page gives, and a write that names one is held to. */
  private versionNow(page: Pick<Page, "path">, blob: string): string {
    return this.localMode() ? pageVersion(this.root, page.path, blob) : blob;
  }

  /** What ui_history answers from, under its policy and checks, tainting with what it holds. */
  private async readHistory(args: { id: string; commit?: string; from?: string; at?: string; limit?: number }) {
    const who = await this.identity.get();
    this.permit("ui_history", who);
    const asked = this.resolve(args.id, who);
    const missing = (sha: unknown) => new ToolError("not_found", `no change \`${String(sha)}\` to \`${asked.id}\``);
    const shas = [args.at, args.from, args.commit].filter((x) => x !== undefined);
    for (const sha of shas) if (typeof sha !== "string" || !SHA.test(sha)) throw missing(sha);
    if (args.at !== undefined ? shas.length > 1 : args.from !== undefined && args.commit === undefined) throw new ToolError("invalid", "`at` goes alone, and `from` with `commit`");
    const limit = args.limit ?? HISTORY_WINDOW;
    const git = await this.history();
    const { page, out } = await this.stable("ui_history", args.id, who, async (page) => {
      // Before anything reads an object: a clone git can't read without fetching isn't read.
      const at = await checkoutOf(git, this.root);
      const log = at && (await this.pageLog(git, page, at.head));
      if (!log) return { why: await noHistory(git, this.root) };
      const { window, cut } = await this.listed(git, page, who, log, (w) => (shas.length ? shas.every((sha) => w.some((c) => c.sha === sha)) : w.length > limit));
      if (!shas.length) return { window: await this.withAgents(git, page, who, window.slice(0, limit + 1)), full: !cut && window.length === HISTORY_WINDOW };
      const commits = shas.map((sha) => window.find((c) => c.sha === sha));
      const gone = commits.indexOf(undefined);
      // Said once `stable` has checked the policy and the page again, not from here.
      if (gone >= 0) return { missing: shas[gone]! };
      const [c, d] = commits as FileCommit[];
      const left = (x: FileCommit) => ({ blob: x.after, commit: x.sha });
      const versions = args.at !== undefined ? [left(c!)] : args.from !== undefined ? [left(c!), left(d!)] : [{ blob: c!.before, commit: `${c!.sha}^` }, left(c!)];
      const [commit] = args.at === undefined ? [c!] : await this.withAgents(git, page, who, [c!]);
      return { window, full: false, commit: commit!, read: await this.versionsOf(git, page, who, versions) };
    });
    if ("why" in out) {
      const why = String(out.why);
      // A change asked for where history can't be read is refused, not answered in the list's shape.
      if (shas.length) throw new ToolError("unavailable", why);
      return { who, page, out: { why }, git, limit };
    }
    if ("missing" in out) throw missing(out.missing);
    this.taint([page]);
    if ("read" in out && out.read) this.taint(out.read.taint);
    return { who, page, out, git, limit };
  }

  /**
   * Page `id` put back to what commit `at` left: proposed through propose_edit, so under its policy,
   * its checks and its lander (a pull request; in local mode, a draft), and never a verification.
   * What comes back is what the page said: its text, title and description. Its id, owner, audience,
   * status and dates stay today's. `version` is the page's as the caller was shown it (ui_history's
   * `now`): a page changed since is refused, or the restore would undo a change nobody saw. So is a
   * version the caller isn't shown whole: they'd publish text they never read.
   */
  async uiRestore(args: { id: string; at: string; reason: string; version: string }) {
    // First: reading the version answers to another tool's rule, and whoever may not write learns nothing of it from here.
    this.permit("ui_restore", await this.identity.get());
    const { page, out } = await this.readHistory({ id: args.id, at: args.at });
    // A list's answer, which `at` never has.
    if (!("read" in out) || !out.read) throw new ToolError("invalid", "restore needs `at`: the version to put back");
    const read = out.read.shown[0]!;
    if (!("body" in read.side)) throw new ToolError("invalid", `the version of \`${page.id}\` that \`${args.at}\` left can't be shown, so it can't be restored`);
    if (!read.whole)
      throw new ToolError("invalid", `the version of \`${page.id}\` that \`${args.at}\` left links to pages you can't see, or that aren't there, so it can't be restored from your view; ask someone on ${page.owner_team}`);
    const { title, body, fields } = read.side;
    const frontmatter: FieldChanges = {
      ...(title !== page.title ? { title } : {}),
      ...(fields.description !== (page.description ?? null) ? { description: fields.description } : {}),
    };
    return this.proposeEdit(
      { id: args.id, body, ...(Object.keys(frontmatter).length ? { frontmatter } : {}), reason: args.reason },
      { version: args.version, sha: args.at, date: out.commit.date, broken: read.broken() },
    );
  }

  /**
   * `versions` of `page` as `who` is shown them: each its file's blob (none where the file wasn't
   * there) and a commit that holds it. Each is redacted against the pages as they were at its commit
   * as well as today (`overlayAt`), and says what it shows to taint with. Withheld, one value
   * whatever the reason, where it isn't this page, `who` couldn't see it, it's too large, or too
   * much has changed since. With each, where its links lead now, and how many attachments it names.
   */
  private async versionsOf(git: GitRunner, page: Page, who: Identity, versions: readonly { blob: string | null; commit: string }[]) {
    const kr = this.repo.config.knowledge_root;
    const at = await checkoutOf(git, this.root);
    // Today as git has it: one named commit, and the working tree against that same commit.
    const head = at && (await listTree(git, this.root, at.head, kr));
    const dirty = at && (await changedPaths(git, this.root, at.head, kr));
    const blobs = await readBlobs(git, this.root, versions.map((v) => v.blob ?? ""), MAX_PAGE_BYTES);
    const taint: { acl: string }[] = [];
    const side = async ({ blob, commit }: (typeof versions)[number]) => {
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
    const sides: Awaited<ReturnType<typeof side>>[] = [];
    for (const v of versions) sides.push(await side(v));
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
    const shown = (s: (typeof sides)[number]) => {
      if (!("v" in s)) return { side: s, links: {}, attachments: 0, broken: () => ({ links: [], cut: false }), whole: true, same: false };
      const { v, then, config } = s;
      const { repo: overlay, kept } = overlayAt(repo, who, then);
      const passesFor = (w: Identity) => overlays(overlayAt(repo, w, then).repo, config);
      const thenPages = [...then.values()].filter((x): x is Page => Boolean(x && isPage(x)));
      const side = this.versionShown(repo, page, who, v, overlays(overlay, config), passesFor, kept, thenPages, taint);
      const dests = pageLinks(side.body);
      // Compared, not read off the placeholder: a hidden reference definition leaves none.
      const whole = side.title === v.title && side.body === v.body && side.fields.description === (v.description ?? null);
      return {
        side,
        links: this.linksNow(repo, page, who, dests, kept),
        attachments: new Set(dests.map((d) => this.attachmentPath(page, d)).filter(Boolean)).size,
        // Asked for by a version being opened or restored, not by a comparison: it looks at files.
        broken: () => this.brokenNow(repo, page, who, dests, kept),
        whole,
        same: whole && v.title === page.title && v.body === page.body && (v.description ?? null) === (page.description ?? null),
      };
    };
    // The hidden store holds the folder as it is; a checkout's commits may not.
    return { shown: sides.map(shown), taint, uncommitted: !git.store && Boolean(dirty?.has(page.path)) };
  }

  /**
   * Where the links of an old version of `page` lead now, as ui_page's `links` (by path): to the
   * page that was at the path then (`kept`), by its id, wherever it is now; to the page there now
   * where none was, or it's the same one. A link whose page is gone leads nowhere: never to another
   * page that took its path. All the pages it names have tainted already, by today's audience too:
   * `versionShown` taints with the page at each link's path now, the one there then, and the page
   * with that one's id now.
   */
  private linksNow(repo: Repo, page: Page, who: Identity, dests: readonly string[], kept: readonly Page[]): Record<string, string> {
    const then = new Map(kept.map((k) => [k.path, k.id]));
    const links: Record<string, string> = {};
    for (const link of new Set(pagePaths(dests))) {
      const path = resolveLink(page.path, link);
      const id = then.get(path);
      const target = id === undefined ? repo.byPath.get(path) : repo.byId.get(id);
      if (target && target !== page && canSee(target, who)) links[path] = target.id;
    }
    return links;
  }

  /**
   * Of an old version's links to pages and attachments, those that would lead nowhere today, or to
   * another page than then, each as the text writes it. A page `who` can't see and one that isn't
   * there are alike, and so are attachments (ui_attachment's rule).
   */
  private brokenNow(repo: Repo, page: Page, who: Identity, dests: readonly string[], kept: readonly Page[]): { links: string[]; cut: boolean } {
    const then = new Map(kept.map((k) => [k.path, k.id]));
    const kr = repo.config.knowledge_root.replace(/\/+$/, "");
    // Each file once, however its links are written, and as many as ui_links_out looks for.
    const files = new Map<string, boolean>();
    let cut = false;
    const links = [...new Set(dests)].filter((d) => {
      const file = this.attachmentPath(page, d);
      if (file) {
        if (!files.has(file)) {
          if (files.size === ATTACHMENTS_LISTED) return void (cut = true);
          files.set(file, !this.besideOf(file, who) || servableSize(this.root, kr, file) === null);
        }
        return files.get(file);
      }
      const [link] = pagePaths([d]);
      const path = link && resolveLink(page.path, link);
      if (!path || !path.endsWith(".md")) return false;
      const target = repo.byPath.get(path);
      return !target || !canSee(target, who) || (then.has(path) && then.get(path) !== target.id);
    });
    return { links, cut };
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
    const truth = v.source_of_truth === undefined ? null : text(v.source_of_truth);
    // By the collection the page is in now: what an old version said of its fields.
    const its = this.fieldsAs({ path: page.path, fields: v.fields }, text);
    // What it shows taints the tab: its own audience, the pages it links to (today's and, where
    // kept, as they were then), the pages its supersedes names, and teams its text names.
    taint.push({ acl: v.acl });
    const keptAt = new Map(kept.map((k) => [k.path, k]));
    for (const link of new Set([...extractLinks(body), ...pagePaths(pageLinks(body))])) {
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
      if (theirText(v.title) !== title || theirText(v.body) !== body || (description !== null && theirText(v.description!) !== description) || (truth !== null && theirText(v.source_of_truth!) !== truth) || its.texts.some(([written, shown]) => theirText(written) !== shown)) taint.push({ acl: team });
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
        source_of_truth: truth,
        ...(its.fields.length ? { fields: Object.fromEntries(its.fields.map((f) => [f.def.name, f.value])) } : {}),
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
    this.nameOwn(page, who, [[page.body, this.pageText(page, who)]]);
    return out.checked ? { ...out, files: this.filesTold(page, who, out.files) } : out;
  }

  /** Those of `files`, by their paths from the repository's top, that `who` may be told `page` names (`hidesFromTop`). */
  private filesTold<T extends { path: string }>(page: Page, who: Identity, files: readonly T[]): T[] {
    const prefix = knowledgePrefix(this.root);
    return files.filter(({ path }) => !this.hidesFromTop(page, who, path, prefix));
  }

  /**
   * Whether `who`, told on `page` of the file at `path` that git has, would learn of a page they can't see: by a path redaction would take from
   * the page's text; by a page's `.assets` folder, which has its name; or by a folder with no page they can see, which reads as none at all.
   */
  private hidesFile(page: Page, who: Identity, path: string): boolean {
    if (this.pageText(page, who, path) !== path) return true;
    const root = `${this.repo.config.knowledge_root.replace(/\/+$/, "")}/`;
    if (!path.startsWith(root)) return false;
    const pages = [...this.repo.pages, ...this.repo.invalid];
    const sees = (p: Page | InvalidPage) => isPage(p) && canSee(p, who);
    const hidden = (of: (p: Page | InvalidPage) => boolean) => pages.some(of) && !pages.some((p) => of(p) && sees(p));
    for (let dir = posix.dirname(path); dir.startsWith(root); dir = posix.dirname(dir)) {
      if (hidden((p) => p.path.startsWith(`${dir}/`)) || (dir.endsWith(".assets") && hidden((p) => assetsDir(p.path) === dir))) return true;
    }
    return false;
  }

  /** `hidesFile` of a path from the repository's top, where the pages' folder is at `prefix`. One outside it is beside no page of it, and goes by its text alone. */
  private hidesFromTop(page: Page, who: Identity, path: string, prefix: string): boolean {
    return path.startsWith(prefix) ? this.hidesFile(page, who, path.slice(prefix.length)) : this.pageText(page, who, path) !== path;
  }

  /**
   * What changed in this repository's files that page `id` names, since it was verified (since-verified.ts), from its text as `who`
   * is shown it, as `uiGone` reads it. `since` is null where there's nothing to say. `url`: the change on GitHub, where the pages are there.
   */
  async uiSinceVerified(args: { id: string }) {
    const who = await this.identity.get();
    this.permit("ui_since_verified", who);
    const prefix = knowledgePrefix(this.root);
    // What someone on no team may be told of, everyone may. Nearly every file is so: one question for each, and not one for each team besides.
    let asked: { page?: Page; of: Map<string, boolean> } = { of: new Map() };
    const couldHide = (page: Page, path: string) => {
      if (asked.page !== page) asked = { page, of: new Map() }; // loaded again meanwhile: who may see what can have changed
      if (!asked.of.has(path)) asked.of.set(path, this.hidesFromTop(page, ANYONE, path, prefix));
      return asked.of.get(path)!;
    };
    const { page, out } = await this.stable("ui_since_verified", args.id, who, async (page) => (await sinceVerified(this.git, this.repo, [{ page, shown: this.pageText(page, who), hides: (path) => couldHide(page, path) && this.hidesFromTop(page, who, path, prefix) }]))[0]!);
    this.taint([page]);
    this.nameOwn(page, who, [[page.body, this.pageText(page, who)]]);
    // Where a file is comes from the repository, not from the page's text, and can be a team's alone to know: noted as a page it goes to is. Every file the
    // answer can rest on counts, told of or not: that none changed, or that there's nothing to say, says as much of one.
    const some = out.seen.filter((path) => couldHide(page, path));
    const theirs = [...who.teams].flatMap((acl) => {
      const without = { ...who, teams: new Set([...who.teams].filter((t) => t !== acl)) };
      return some.filter((path) => this.hidesFromTop(page, without, path, prefix)).map((path) => ({ id: path, path: path.startsWith(prefix) ? path.slice(prefix.length) : path, acl }));
    });
    this.nameOwn(page, who, [], theirs);
    if (!out.said) return { since: null };
    const { compared, files, ...said } = out.said;
    const { config } = this.current();
    const at = config.github.repo && `https://${githubHost(config)}/${config.github.repo}`;
    return { ...said, files: files.map((f) => ({ ...f, ...(at && compared ? { url: changeUrl(at, f, compared, said.since) } : {}) })) };
  }

  /**
   * Page `id`'s sources and whether each file changed since its pin, read with the caller's own
   * token. A source's repository and path are shown only once it's confirmed, by its repository's id,
   * as one a page may name (as verify shows them). Reads are kept per caller.
   */
  async uiSources(args: { id: string }) {
    const who = await this.identity.get();
    this.permit("ui_sources", who);
    const first = this.resolve(args.id, who);
    const count = first.sources?.length ?? 0;
    const problem = Boolean(first.sourcesProblem);
    if (!count && !problem) return { checked: true, sources: [], problem: false };
    const read = this.sourcesAs(who, first);
    if (!read) {
      this.taint([first]);
      return { checked: false, count, problem, why: NO_SOURCES_READ };
    }
    // A malformed field names nothing that can be checked; its message isn't repeated here.
    if (problem) {
      this.taint([first]);
      return { checked: true, sources: [], problem: true };
    }
    const { page, out } = await this.stable("ui_sources", args.id, who, (page) => checkSources([page], read.gh, read.opts));
    const sources = (out[0]?.sources ?? []).map((s) => this.sourceOf(page, s));
    this.taintSources(page, who, sources);
    return { checked: true, problem: false, sources };
  }

  /**
   * The caller's teams' pages that a source of theirs changed on since the commit the page names: how many did, and how long the
   * page has waited, the longest first. No file is named, which each page's own view does (`uiSources`). Without `all`, internal
   * pages whose titles name no team's page only, as every list on the overview; `others` counts the rest. `unchecked`:
   * how many of all their pages' sources GitHub gave no answer for. A page whose sources were changed during the look is left out.
   * In local mode `waiting` is left out: it goes by GitHub's record of the branch, never by a commit's own date.
   */
  async uiSourceChanges(args: { all?: boolean; limit?: number } = {}) {
    const who = await this.identity.get();
    this.permit("ui_source_changes", who);
    const theirs = () => visiblePages(this.current(), who).filter((p) => p.status !== "deprecated" && namesSources(p) && who.teams.has(p.owner_team.toLowerCase()));
    const pages = theirs();
    if (!pages.length) return { checked: true, pages: [], total: 0, others: 0, unchecked: 0 };
    const read = this.sourcesAs(who, pages[0]!);
    if (!read) return { checked: false, why: NO_SOURCES_READ };
    // One look for them all, within one budget. A path that any page naming it has hidden from the caller is read for none.
    const hides = (path: string) => pages.some((p) => p.sources?.some((s) => s.path === path) && this.pageText(p, who, path) !== path);
    const reports = new Map((await checkSources(pages, read.gh, { ...read.opts, budget: UI_CHANGES_BUDGET, hides, when: who.mode === "github" })).map((r) => [r.path, r]));
    this.permit("ui_source_changes", who);
    const now = theirs().filter((p) => pages.some((was) => was.path === p.path && pinsOf(was) === pinsOf(p)));
    const quiet = (p: Page) => args.all || this.sameAudience(p, ACL_INTERNAL, who);
    const rows = now.flatMap((page) => {
      const r = reports.get(page.path)!;
      const changed = changedOf(r).length;
      return changed ? [{ page, changed, waiting: who.mode === "github" ? (sourceWait(r, page, this.now()) ?? null) : undefined }] : [];
    });
    rows.sort((a, b) => (b.waiting?.days ?? -1) - (a.waiting?.days ?? -1) || a.page.path.localeCompare(b.page.path));
    const listed = rows.filter((r) => quiet(r.page));
    const shown = listed.slice(0, args.limit);
    this.taintShown(shown.map((r) => r.page), who);
    return {
      checked: true,
      pages: shown.map(({ page, changed, waiting }) => ({ ...this.summary(page, who), changed, ...(waiting === undefined ? {} : { waiting }) })),
      total: listed.length,
      others: rows.length - listed.length,
      unchecked: now.reduce((n, p) => n + (p.sourcesProblem ? 1 : reports.get(p.path)!.sources.filter((s) => s.outcome.state === "unchecked").length), 0),
    };
  }

  /** `sourceState`, and of a file that's named, whether anyone checked the page against it (null: it can't be told) and the day of the version it's named by. */
  private sourceOf(page: Page, s: SourceReport) {
    const more = s.confirmed ? { checked: checkedAgainst(page, s, changedSinceVerified(this.repo, this.now())), ...(s.day ? { day: s.day } : {}) } : {};
    return { ...sourceState(s), ...more };
  }

  /**
   * One of page `id`'s sources, by its place in the list `ui_sources` gives, as that says of it; a file
   * that was modified also with its text at the pin and now, or why it isn't shown. By its place: asked by
   * name, the answer or the time it took could say that a source `ui_sources` doesn't name is on the page.
   */
  async uiSourceChange(args: { id: string; source: number }) {
    const who = await this.identity.get();
    this.permit("ui_source_change", who);
    const first = this.resolve(args.id, who);
    const read = this.sourcesAs(who, first);
    if (!read) {
      this.taint([first]);
      throw new ToolError("unavailable", NO_SOURCES_READ);
    }
    const { page, out } = await this.stable("ui_source_change", args.id, who, (page) => checkSources([{ ...page, sources: page.sources?.slice(args.source, args.source + 1) }], read.gh, { ...read.opts, texts: true }));
    this.taint([page]);
    const s = out[0]?.sources[0];
    if (!s) throw new ToolError("invalid", "the page names no such source now: load it again");
    if (s.own && s.text && "before" in s.text) s.text = this.ownText(page, who, s.path, s.text);
    const shown = this.sourceOf(page, s);
    this.taintSources(page, who, [shown]);
    return shown;
  }

  /**
   * What changed in a file of this repository, as `who` may see it: CODEOWNERS, or a site's menu, names pages
   * as a page's own text does, so it's redacted, and noted, as that is.
   */
  private ownText(page: Page, who: Identity, path: string, text: { before: string; after: string }): SourceText {
    const at = { ...page, path };
    const [before, after] = [this.pageText(at, who, text.before), this.pageText(at, who, text.after)];
    this.nameOwn(at, who, [[text.before, before], [text.after, after]]);
    return before === after ? { why: SOURCE_REASONS.hiddenLines } : { before, after };
  }

  /** What an answer says of `page`'s sources is the page's, their paths too: the session is tainted as a read of its text would be. */
  private taintSources(page: Page, who: Identity, shown: readonly (SourceFile | { reason: string })[]): void {
    this.taint([page]);
    this.nameOwn(page, who, shown.flatMap((s) => ("path" in s ? [[s.path, this.pageText(page, who, s.path)] as const] : [])));
  }

  /**
   * What every look at `page`'s sources goes by: which files of this repository a page may name, and what
   * `who` isn't shown of their paths; and in team mode, whether the person, not the server, can read each
   * repository, which GitHub is asked.
   */
  private sourceRules(page?: Page, who?: Identity): SourceOptions {
    const team = this.team;
    return {
      ...knowledgeOf(this.root, this.current().config),
      ...(page && who ? { hides: (path) => this.pageText(page, who, path) !== path } : {}),
      ...(team ? { canRead: (repo) => team.canRead(repo) } : {}),
    };
  }

  /**
   * How `who` reads `page`'s sources: their own client, within the web app's budget, with what's kept for them; in local mode, the
   * checkout's own files, from git; null where there's no way to.
   */
  private sourcesAs(who: Identity, page: Page): { gh: GitHubClient | SourceReads; opts: SourceOptions } | null {
    if (who.mode === "local") {
      const local = localSources(this.root, this.current().config, this.loaded?.origin()?.repo);
      // The commits and trees it read are kept, so the overview's list reads each once. Its last commit never is.
      return local && { gh: local.gh, opts: { cache: sourceCacheFor(`\0${resolve(this.root)}`, 0), ...this.sourceRules(page, who), ...local.opts } };
    }
    const gh = this.identity.github;
    const knowledgeRepo = this.current().config.github.repo;
    if (who.mode !== "github" || !gh || !knowledgeRepo || !who.login) return null;
    const cache = sourceCacheFor(`${knowledgeRepo.toLowerCase()}\0${who.login.toLowerCase()}`);
    return { gh, opts: { budget: UI_SOURCE_BUDGET, cache, ...this.sourceRules(page, who) } };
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
   * Where nothing matched, `left_out` counts what would have: `stale`, the drafts and pages past review the
   * gate kept out; `filters`, without the filters; `both`, where neither alone gives any. Each only if there are some.
   * The filters say which pages are searched, never their order: a typo is forgiven where none of those
   * holds the word as typed. A page the query names by its address or path comes first, then those that describe a file whose path is in it (`pagesNamed`). `changed_within` reads git's dates: a page it has none for is in no
   * window, and with none at all the search is refused, saying why.
   */
  async uiSearch(args: {
    query: string;
    type?: PageType;
    owner_team?: string;
    applies_to?: string;
    folder?: string;
    changed_within?: ChangedWithin;
    include_stale?: boolean;
    limit?: number;
    offset?: number;
  }) {
    if (!args.query?.trim()) throw new ToolError("invalid", "query is empty");
    const window = args.changed_within;
    if (window !== undefined && !Object.hasOwn(CHANGED_WITHIN, window)) throw new ToolError("invalid", `unknown changed_within \`${window}\``);
    const who = await this.identity.get();
    this.permit("ui_search", who);
    const changed = window === undefined ? null : await this.changeDates();
    // The look at the repo after the last await.
    const repo = this.current();
    this.permit("ui_search", who);
    if (changed && !changed.dates) throw new ToolError("unavailable", `no change dates: ${changed.why}`);
    const since = window === undefined ? "" : formatDate(subtractDuration(utcToday(this.now()), parseDuration(CHANGED_WITHIN[window])!));
    const index = this.index;
    const denied = repo.config.policy.include_stale === "denied";
    const includeStale = Boolean(args.include_stale) && !denied;
    const limit = Math.min(Math.max(args.limit ?? 25, 1), 100);
    const offset = Math.max(args.offset ?? 0, 0);
    const now = this.now();
    const matches = this.matching(args, repo);
    const among = new Set(visiblePages(repo, who).filter((p) => matches(p) && (!changed?.dates || (changed.dates.get(p.path) ?? "") >= since)));
    const accept = (i: number) => among.has(repo.pages[i]!);
    const query = parseQuery(args.query);
    if (query.phrases.length && !index.hasPositions) throw new ToolError("unavailable", "phrase search needs docsworth serve");
    const match = (accept: (i: number) => boolean): PeopleMatch => {
      // In an order no page they can't see has a part in: a guest has no clone to have read its words in.
      const own = who.guest ? (this.loaded.guestIndex ??= index.only((i) => canSee(repo.pages[i]!, who))) : index;
      const found = own.match(query, accept);
      return { ...found, hits: namedFirst(found.hits, this.pagesNamed(args.query, who, found.hits, accept, (p) => p), accept) };
    };
    const found = match(accept);

    const rows: Page[] = [];
    let drafts = 0;
    const gated: { page: Page; reason: string }[] = [];
    for (const hit of found.hits) {
      const page = repo.pages[hit.index]!;
      const status = pageStatus(page, repo, now);
      if (status.citable || includeStale) rows.push(page);
      else if (++drafts && gated.length < 5) gated.push({ page, reason: this.reasonFor(status, who) });
    }
    // Nothing matched: how many pages they can see would, with more let in. Counts, as `total` is, so nothing is tainted.
    const leftOut = () => {
      const everywhere = (stale: boolean) => {
        const all = new Set(visiblePages(repo, who));
        return match((i) => all.has(repo.pages[i]!)).hits.filter((h) => stale || pageStatus(repo.pages[h.index]!, repo, now).citable).length;
      };
      const filtered = Boolean(args.type || args.owner_team || args.applies_to || args.folder || window);
      const filters = filtered ? everywhere(includeStale) : 0;
      const both = filtered && !filters && !drafts && !includeStale && !denied ? everywhere(true) : 0;
      return { ...(drafts && !denied ? { stale: drafts } : {}), ...(filters ? { filters } : {}), ...(both ? { both } : {}) };
    };
    const shown = rows.slice(offset, offset + limit);
    const excluded = offset === 0 ? gated : [];
    const results = shown.map((page) => {
      const status = pageStatus(page, repo, now);
      const title = this.titleOf(page, who);
      const { snippet, heading, section, marked } = this.whereMatched(page, who, title, found);
      return {
        ...this.summary(page, who),
        snippet,
        marks: { title: marksIn(title, marked), snippet: marksIn(snippet, marked) },
        ...(heading ? { heading, section } : {}),
        ...(status.citable ? {} : { gate: this.reasonFor(status, who) }),
      };
    });
    this.taint([...shown, ...excluded.map((x) => x.page)]);
    return {
      results,
      excluded: excluded.map(({ page, reason }) => {
        const title = this.titleOf(page, who);
        return { id: page.id, title, owner_team: page.owner_team, reason, marks: { title: marksIn(title, marksFor(found, [title])) } };
      }),
      total: rows.length,
      ...(offset + limit < rows.length ? { next_offset: offset + limit } : {}),
      ...(denied ? { stale_denied: true } : {}),
      ...(rows.length === 0 && offset === 0 ? { left_out: leftOut() } : {}),
    };
  }

  /**
   * Where a people's query matched in `page` as `who` is shown it: the section (a heading and what
   * follows it, up to the next) holding the most marked words, and a snippet cut from it; the
   * whole page's text when no section holds one. The page is read as the page view reads it: the
   * title line split off by `titleLine` and parsed apart (its heading still counts toward the ids
   * after it). `heading` is the text of every heading through the section's, for an h2–h6 among
   * the first MAX_LINKED_HEADINGS, and `section` the headings it sits under, from its h2 down.
   * `marked`: what to mark in it.
   */
  private whereMatched(page: Page, who: Identity, title: string, found: PeopleMatch): { snippet: string; marked: ReturnType<typeof marksFor>; heading?: string[]; section?: string[] } {
    const { headings, levels, sections } = pageSections(this.pageText(page, who), title);
    const marked = marksFor(found, [title, ...sections.map((s) => s.text)]);
    let best: (typeof sections)[number] | null = null;
    let most = 0;
    // By every match where no section holds a marked one: "back" is in the title, "backend" in the text.
    let by = marked;
    for (by of [marked, found]) {
      for (const s of sections) {
        const n = marksIn(s.text, by).length;
        if (n > most) [best, most] = [s, n];
      }
      if (best) break;
    }
    const terms = new Set([...by.terms, ...by.phrases.flat()]);
    const snippet = snippetAround(best ? best.text : sections.map((s) => s.text).join(" "), terms);
    if (best === null || best.heading < 0 || best.level < 2 || best.heading >= MAX_LINKED_HEADINGS) return { snippet, marked };
    // The headings it sits under, h2 down, for the app to name it by: `Rollback > Steps`.
    const section = [best.heading];
    for (let i = best.heading - 1; i >= 0 && levels[section[0]!]! > 2; i--) if (levels[i]! < levels[section[0]!]! && levels[i]! >= 2) section.unshift(i);
    return { snippet, marked, heading: headings.slice(0, best.heading + 1), section: section.map((i) => headings[i]!) };
  }

  /** The templates on offer now, whether each reads the same to everyone kept for the load. */
  private templatesNow(repo: Repo) {
    const { openTexts } = this.loaded;
    return pageTemplates(repo, (body, path) => {
      const key = createHash("sha256").update(`${path}\0${body}`).digest("base64");
      let open = openTexts.get(key);
      if (open === undefined) openTexts.set(key, (open = this.pageText({ path, body }, ANYONE) === body));
      return open;
    }).templates;
  }

  /** What every write needs first: the policy, a live identity, a GitHub repo. */
  private async writeIdentity(tool: string): Promise<Writer> {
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
  private async landerFor(who: Identity, gh: GitHubClient | null, repoSlug: string | null, tool?: string): Promise<Lander> {
    if (!gh || !repoSlug) return new FolderLander(this.root, this.current().config, who.login ?? "the local person", undefined, this.folderWritten ?? undefined);
    return new GitHubLander(gh, repoSlug, await this.pushContext(who, gh, repoSlug, tool), this.openedFor(who));
  }

  private get writtenFrom(): WrittenFrom | null {
    return writtenFrom(this.surface, this.clientName?.());
  }

  /** Whether an agent writes in this session: what a change to a page says in its commit. A verify never does, being a person's word. */
  private get byAgent(): boolean {
    return this.writtenFrom === "agent";
  }

  /** How a pull request's last line begins: the tool that opened it, for whom, and what it was written from where that's known. */
  private openedFrom(tool: string | null, login: string | null): string {
    const from = this.writtenFrom;
    const opened = `Opened by Docsworth${tool ? ` \`${tool}\`` : ""}`;
    return from === "agent" ? `${opened}. Written by an agent for @${login}` : `${opened}${from ? ` from ${from},` : ""} on behalf of @${login}`;
  }

  /** Team mode: the person a write is for, credited in each commit and noted with each PR it opens. */
  private openedFor(who: Identity) {
    const team = this.team;
    if (!team || !who.login || team.userId === null) return null;
    const login = who.login;
    return { credit: coAuthor(team.userId, login), record: (n: number, branch: string) => team.record(n, branch, login) };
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

  private async pushContext(who: Identity, gh: GitHubClient, repoSlug: string, tool?: string) {
    // A guest has no push access and needs none to comment, which changes no page: the server's account writes it.
    const comments = who.guest !== undefined && tool !== undefined && toolSpec(tool)?.policy === "comment";
    if (!who.canWrite && !comments) throw new ToolError("forbidden", this.team ? `@${who.login} has no push access to ${repoSlug}` : `your token has no push access to ${repoSlug}`);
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
  private async writeContext(tool: string, id: string, by?: Writer): Promise<WriteContext> {
    const { who, gh, repoSlug } = by ?? (await this.writeIdentity(tool));
    const page = this.resolve(id, who);
    return { who, page, lander: await this.landerFor(who, gh, repoSlug, tool) };
  }

  /** The same for a write that creates a page: no id to resolve. */
  private async newWriteContext(tool: string): Promise<Omit<WriteContext, "page">> {
    const { who, gh, repoSlug } = await this.writeIdentity(tool);
    return { who, lander: await this.landerFor(who, gh, repoSlug) };
  }

  /**
   * The taint check: a session that saw team-only pages writes only into pages with that audience.
   * `own`, the page written, may itself name a team's pages: its text holds that much already. A
   * caller that passes it holds what it writes to `refuseShown`.
   */
  private refuseLeak(tool: string, acl: string, what: string, own?: string): void {
    const leaking = this.taintFor(own).filter((a) => a !== acl);
    if (leaking.length)
      throw new ToolError(
        "forbidden",
        `this session read pages restricted to ${leaking.map((a) => `@${this.repo.config.github.org}/${a}`).join(", ")}; ${tool} can only ${what} (this ${tool === "draft_page" ? "one would be" : "page is"} \`${acl}\`)`,
      );
  }

  /**
   * Refuses writing `next` on `page` where a reader would be shown words that its own text has kept
   * from them in this session, or keeps from them `now`, and that `now` doesn't show them.
   * `next`: what it will show, where it will be (`path`). A line of `texts` that `who` isn't shown as written
   * counts as shown, unless it's `known`: it may be hidden only because it names a page that isn't
   * there, and would show once one is, or one that others can see. (A `known` line shows more where a
   * reference it uses is defined anew: words `who` was never shown there, so not this session's to keep.)
   * Every version of the page this session was shown is read, for each reader: a long session's check is
   * a longer one.
   */
  private refuseShown(
    page: Page,
    who: Identity,
    next: Partial<Shown> & { path?: string; known?: ReadonlySet<string | undefined> },
    now: Shown = { texts: [page.title, page.body, ...stringsIn([page.description, page.source_of_truth]), ...(this.collected(page.path, who) ? fieldTexts(page.fields) : [])], ids: page.supersedes ?? [], raw: page.applies_to ?? [] },
  ): void {
    const own = this.named.get(page.id);
    if (!own) return;
    const { texts = [], ids = [], raw = [], path = page.path, known = new Set() } = next;
    // Each text is read for each reader once: a long page takes a while, and everyone this process serves waits.
    const views = new Map<string, string>();
    const shown = (reader: Identity, at: string, text: string) => {
      const key = `${audience(reader)}\n${at}\n${text}`;
      const view = views.get(key) ?? textFor(this.repo, this.mirror, at, reader, text);
      views.set(key, view);
      return view;
    };
    const kept = [...own.texts];
    for (const text of now.texts) {
      const t = { path: page.path, text, shown: shown(who, page.path, text) };
      if (!kept.some((k) => k.path === t.path && k.text === text && k.shown === t.shown)) kept.push(t);
    }
    const unseen = texts.flatMap((t) => this.unseen(who, t, path).map((n) => t.split("\n")[n])).filter((line) => !known.has(line));
    const named = (at: string, ts: readonly string[]) => ts.flatMap((t) => this.teamsNamed({ ...page, path: at }, who, t, shown(who, at, t)).map(({ acl }) => acl));
    // The teams its text hides something by: as this session was shown it, and as it is now.
    const hides = [...new Set([...own.teams, ...named(page.path, now.texts)])];
    const { repo: slug } = this.repo.config.github;
    const address = (p: Page) => `${slug ? `https://github.com/${slug}/blob/${this.defaultBranch ?? "main"}/` : ""}${p.path}`;
    for (const reader of readersOf(page, who, [...hides, ...named(path, texts)])) {
      const hidden = [
        ...kept.map((t) => hiddenWords(t.shown, shown(reader, t.path, t.text))),
        ...[...own.linked].filter(([, acl]) => !canSee({ acl }, reader)).map(([names]) => hiddenWords(names, "")),
      ];
      const words = new Set(hidden.flatMap((w) => [...w]));
      const shows = (at: string, v: Shown) => [...v.texts.map((t) => shown(reader, at, t)), ...v.ids.filter((id) => this.showsId(id, reader)), ...v.raw];
      // Each text alone: words that end one and start the next aren't running.
      const added = new Set([...shows(path, { texts, ids, raw }), unseen.join("\n")].flatMap((text) => [...shownIn(words, text)]));
      const take = (texts: readonly string[]) => added.size && texts.forEach((text) => shownIn(added, text).forEach((run) => added.delete(run)));
      if (added.size) take(shows(page.path, now));
      // Nor are words hidden that they can read in the title, id or address of a page they can see.
      for (const p of added.size ? visiblePages(this.repo, reader) : []) take([this.titleOf(p, reader), p.id, address(p)]);
      for (const m of added.size ? visibleMirror(this.mirror, reader) : []) take([m.url]);
      if (added.size)
        throw new ToolError(
          "forbidden",
          `this would show people not on ${this.teamList(hides.filter((t) => t !== page.acl && !reader.teams.has(t)))} words that \`${page.id}\` hides from them: ${[...added].slice(0, 3).map((run) => `\`${run}\``).join(", ")}; take them out, or link to the page they come from instead`,
        );
    }
  }

  /**
   * The same for a change to `page`'s file, `current` as the branch has it: an edit could take the
   * link off words there that this session wasn't shown. `moved`: where the page goes, since a link
   * hides by where it leads, and `current` with its links rewritten for there.
   */
  private refuseShownIn(page: Page, who: Identity, current: string, next: string, moved = { path: page.path, text: current }): void {
    if (!this.named.has(page.id)) return;
    const its = this.collected(page.path, who);
    // Where the page leaves its collection nothing shows its fields: what they hide here is hidden there too, and what they say anew is held as before.
    const theirs = its || this.collected(moved.path, who);
    const [now, there] = [textsIn(current, its), textsIn(moved.text, theirs)];
    // The lines they aren't shown now, as they'll stand where the page goes.
    const known = new Set(now.texts.flatMap((t, i) => this.unseen(who, t, page.path).map((n) => there.texts[i]?.split("\n")[n])));
    this.refuseShown(page, who, { ...textsIn(next, theirs), path: moved.path, known }, now);
  }

  /** The teams `page`'s own text has named in this session, but its own audience, for a refusal to name. */
  private teamsNamedBy(page: Page): string {
    return this.teamList([...(this.named.get(page.id)?.teams ?? [])].filter((t) => t !== page.acl));
  }

  private teamList(teams: readonly string[]): string {
    return teams.map((t) => `@${this.repo.config.github.org}/${t}`).join(", ");
  }

  /** The lines of `text` that `who` isn't shown as they're written, at `path`, by number. */
  private unseen(who: Identity, text: string, path: string): number[] {
    const mine = new Set(this.pageText({ path, body: "" }, who, text).split("\n"));
    return text.split("\n").flatMap((line, n) => (mine.has(line) ? [] : [n]));
  }

  /** `restore`: ui_restore's, never a tool's argument: the version to put back, and the page's it was asked for over. */
  async proposeEdit(args: {
    id: string;
    edits?: Edit[];
    body?: string;
    content?: string;
    append?: string;
    /** Fields set on the frontmatter as it is on the default branch, alone or with a change to the text. */
    frontmatter?: FieldsGiven;
    reason: string;
    draft?: boolean;
    polish?: boolean;
    /** A new path for the page, under the knowledge root: one PR moves its file and attachments, and rewrites the links to them. */
    move_to?: string;
    /** Files committed in the page's `.assets/`, each linked from the page as it will be. */
    attachments?: { name: string; data: string }[];
    /** Add the change to this open Docsworth PR of the caller's, instead of opening one. */
    pr_number?: number;
  }, restore?: { version: string; sha: string; date: string; broken: { links: string[]; cut: boolean } }) {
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
      // To someone told of no collection, `fields` is a key there isn't, whatever the config has.
      let told: readonly Told[] = [];
      if (typeof args.frontmatter === "object" && args.frontmatter !== null && Object.hasOwn(args.frontmatter, "fields")) {
        const caller = await this.identity.get();
        told = this.collectionsFor(caller);
        // That it's one at all says there is some collection: where only teams' pages say so, of any, it tells of them. The page's readers know of
        // one by its own team's.
        const acl = this.pageFor(args.id, caller)?.acl;
        const known = told.find((t) => !t.teams.length || t.teams.some((team) => team === acl));
        this.tell(known ? [known] : told, acl);
      }
      try {
        fields = checkFields(args.frontmatter, this.current().config.github.repo, told.length > 0);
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
    let dest: string | undefined;
    if (args.move_to !== undefined) {
      if (args.polish) throw new ToolError("invalid", "a polish keeps every link as written, so it can't go with `move_to`");
      if (args.pr_number !== undefined) throw new ToolError("invalid", "`move_to` can't go with `pr_number`: a PR that moves a page can't be updated here; open a new one");
      const root = this.current().config.knowledge_root;
      const shape = checkDestination(root, fromRoot(root, args.move_to), "");
      if ("refused" in shape) throw new ToolError("invalid", shape.refused);
      dest = shape.path;
    }
    const uploads = this.checkUploads(args);
    if (args.pr_number !== undefined && args.draft !== undefined) throw new ToolError("invalid", "`draft` can't change an open PR; leave it out with `pr_number`");
    const by = await this.writeIdentity("propose_edit");
    if (args.pr_number !== undefined && by.gh && !this.pageFor(args.id, by.who)) return this.editDraft(args, fields, by);
    const ctx = await this.writeContext("propose_edit", args.id, by);
    const { who, page, lander } = ctx;

    // By where the page will be: a move can take it into another collection, or out of one.
    if (fields?.fields) this.checkFit(fields.fields, dest ?? page.path, page.acl, who);
    // Taint check: once this session has seen a team-only page, refuse to write into a
    // page with a different (broader) audience, which could carry that content out.
    this.refuseLeak("propose_edit", page.acl, "target pages with the same audience", page.id);
    // What the page's own text named may be written only where it's hidden as it is now: the text is
    // checked as it's built, and what goes beside it here, as typed. A file can't be read for it.
    this.refuseShown(page, who, { raw: [args.reason, args.move_to ?? "", ...[...(fields?.sources?.add ?? []), ...(fields?.sources?.remove ?? [])].flatMap((f) => [f.repo, f.path])] });
    const teams = this.teamsNamedBy(page);
    if (uploads.length && teams)
      throw new ToolError("forbidden", `this page names pages only ${teams} can see, and a file can't be checked for what it says of them: leave it out, or have someone not on ${teams} attach it`);
    if (fields?.supersedes) {
      this.taint([page]); // whether it lists a page is something of it
      this.checkReplaces(fields.supersedes, page, who);
    }
    const files = fields?.sources && (await this.findFiles(ctx, fields.sources));
    if (args.move_to !== undefined || args.attachments !== undefined || args.pr_number !== undefined) return this.proposeChange(args, ctx, fields, uploads, files);

    let checked: string | undefined;
    let named: FilesNamed | undefined;
    let length: LengthChange | null = null;
    let cut: string | null = null;
    // The `frontmatter` fields the PR changes from the default branch's, by whichever argument:
    // one already holding its value isn't one.
    let changedFields: string[] = [];
    const retiring = () => changedFields.includes("status") && fields?.status === "deprecated";
    // The page as written, for the answer's status (local mode).
    let written = "";
    let elsewhere: Elsewhere = () => [];
    // Local mode: the draft rule made a canonical page a draft, so its verified copy is kept.
    let keep = false;
    const landed = await this.land(lander, {
      agent: this.byAgent,
      verb: "propose",
      pageId: page.id,
      path: page.path,
      transform: (current) => {
        // The page on the default branch must be the one resolved here, before anything is applied
        // to it: an audience narrowed there since the load isn't written into from this view, and
        // whether an edit matched says nothing of what it holds.
        if (!samePage(current, page) || (files && dateOf(current) !== files.fileDate)) throw stalePage(page, lander);
        // Against the file being replaced, with no await between this and the write: checked any
        // earlier, a change could land in between and be undone unseen.
        if (restore && this.versionNow(page, gitBlobSha(Buffer.from(current, "utf8"))) !== restore.version)
          throw new ToolError("unavailable", `\`${page.id}\` changed since you opened this version: reload it, and look at what changed before restoring over it${lander.kind === "folder" ? "" : `. If it reads the same, the server's checkout is behind ${lander.base}: update that first`}`);
        const r = this.applyProposal(page, who, args, fields, current, Boolean(restore), files);
        changedFields = r.changedFields;
        checked = r.checked;
        named = r.named;
        elsewhere = this.elsewhere(page, current, current, r.next);
        length = lengthOf(current, r.next);
        cut = this.askToCut(page, who, args, current, length);
        // Locally no one merges: a changed canonical page is a draft until a person verifies it,
        // and agents are answered from the version a person verified meanwhile.
        if (lander.kind === "github") this.refuseNewCanonical(current, r.next, page);
        this.refuseShownIn(page, who, current, r.next);
        written = lander.kind === "folder" ? this.drafted(current, r.next) : r.next;
        keep = lander.kind === "folder" && keepsVerified(current, written);
        return written;
      },
      ...(lander.kind === "folder" ? { copies: () => (keep ? [{ id: page.id, keep: page.path }] : []) } : {}),
      // Worked out after the transform, which finds what the fields change.
      commitMessage: () => `docs(${page.id}): ${restore ? `restore the version of ${restore.date} (${restore.sha.slice(0, 7)})` : args.polish ? "polish" : retiring() ? "retire" : args.append !== undefined ? "proposed addition" : "proposed edit"}\n\n${args.reason.trim()}`,
      title: () => (restore ? `Restore the version of ${restore.date}: ${page.title}` : args.polish ? `polish(${page.id}): ${page.title}` : retiring() ? `Retire: ${page.title}` : args.append !== undefined ? `Proposed addition: ${page.title}` : `Proposed edit: ${page.title}`),
      body: () => [
        `**Page:** \`${page.id}\` (${page.path}), owned by @${this.repo.config.github.org}/${page.owner_team}`,
        ...lengthLines(length),
        "",
        // Not "by the agent": a person may have written it in the web app. The last line says which, where that's known.
        "**Reason given:**",
        "",
        args.reason.trim(),
        ...(restore ? ["", `**Restores:** the page's text, title and description as commit ${restore.sha} left them, on ${restore.date}. Everything else stays as it is.`] : []),
        ...(restore?.broken.links.length ? ["", `**Links that lead nowhere now, or to another page:** ${restore.broken.links.length}. They come back as they were.`] : []),
        ...(restore?.broken.cut ? ["", `Only the first ${ATTACHMENTS_LISTED} files it links were looked for.`] : []),
        // The names only: the diff shows the values, and page text here would render, mentions included.
        ...(changedFields.length ? ["", `**Fields changed:** ${changedFields.join(", ")}`] : []),
        ...namedLines(named),
        ...saidLines(elsewhere(ANYONE)),
        ...(checked
          ? [
              "",
              "**Polish guard:** " + checked + ".",
              "",
              "The guard compares structure. It refuses a change of order only where the page states one (numbered steps, \"A, then B\", \"if C, X\") and the words still match. It can't tell:",
              "",
              "- whether bullets or plain sentences changed order, a step that was also reworded or taken out of its numbered list, or steps that share most of their words;",
              "- whether a condition written after its action (\"X if C\") moved to another;",
              "- when a reworded sentence now means something else.",
              "",
              "So please read the diff before approving, the order of the steps above all.",
            ]
          : []),
        "",
        `_${this.openedFrom(restore ? "ui_restore" : "propose_edit", who.login)}. Nothing merges without owner review._`,
      ].join("\n"),
      draft: args.draft,
    });
    if (landed.kind === "applied") return this.withSaid({ id: page.id, path: page.path, ...appliedAnswer(landed, statusOf(written)), ...noted(keep && waitingNote(page, pageStatus(page, this.repo, this.now())), cut) }, who, elsewhere);
    // A literal, as the other answers are: their union keeps the fields a move or attachment adds.
    return this.withSaid({ ...prAnswer(landed), ...namedAnswer(named), ...noted(landed.note, cut) }, who, elsewhere);
  }

  /**
   * What an agent whose change, from `before` to `after`, only made `page` longer is asked, or null. Not of an `append`,
   * which is how a person's addition is asked for, nor of a page it drafted here. By the text as `who` is shown it: by
   * the whole, whether it's asked would say how many words the page hides from them. `main`: the default branch's page.
   */
  private askToCut(page: Page, who: Identity, args: ProposalText, main: string, length: LengthChange | null): string | null {
    if (!this.byAgent || args.append !== undefined || this.made.has(page.id) || !length) return null;
    // By the page as they were shown it, and what they wrote as they wrote it, now or in their own PR: redacted, it would say whether a page it names is there.
    const hides = shownWords(textOf(main)) - shownWords(this.pageText(page, who, textOf(main)));
    return onlyGrew({ ...length, before: length.before - hides, after: length.after - hides }) ? ONLY_GREW : null;
  }

  /** What an agent whose draft is `words` long is asked, or null. A person who saves a page in the web app wrote it as long as they meant to. */
  private askShorter(words: number, went: keyof typeof LONG_NOTES): string | null {
    return this.byAgent && words > LONG_PAGE ? LONG_NOTES[went](saidWords(words)) : null;
  }

  /**
   * propose_edit on a page no checkout has yet: still in the caller's own open draft PR, where its text or what it replaces
   * can be changed, as one commit. An id in no such PR gets one not_found, a hidden page's as one that never was.
   */
  private async editDraft(args: Parameters<KnowledgeService["proposeEdit"]>[0], fields: FieldChanges | undefined, { who, gh, repoSlug }: Writer) {
    const { id, pr_number, reason, frontmatter, body, ...rest } = args;
    const n = pr_number!;
    const notFound = () => new ToolError("not_found", `no page with id \`${id}\`, and no open Docsworth draft PR #${n} of yours adds one`);
    const lander = (await this.landerFor(who, gh, repoSlug)) as GitHubLander;
    const pr = await this.readDraftPr(lander, n, who, notFound);
    // Read at the PR's head: GitHub's list of its files, which says where the page is, can be behind the last commit.
    const path = pr.pages.find((p) => p.id === id)?.path;
    const at = path === undefined ? null : await lander.tree.file(path, pr.head);
    const page = at && parsePage(path!, at.text);
    if (!page || !isPage(page) || page.id !== id || !canSee(page, who)) throw notFound();
    this.taint([page]); // every answer from here on is something of it
    const more = Object.values(rest).some((v) => v !== undefined && v !== false);
    if (body !== undefined && frontmatter === undefined && !more) return this.rewriteDraft(lander, pr, page, at.text, body, reason);
    if (body !== undefined || !fields?.supersedes || Object.keys(fields).length > 1 || more)
      throw new ToolError("invalid", `\`${id}\` is still in PR #${n}, where only its text (a whole new \`body\`) or what it replaces (\`frontmatter.supersedes\`) can be changed from here, each alone: change the rest of it on GitHub, or once that PR is merged`);
    // Opened verified, it's citable once merged, and so is what it says it replaces.
    this.draftVerified({ owner_team: page.owner_team, verified: page.status === "canonical" }, who, lander);
    this.refuseLeak("propose_edit", page.acl, "target pages with the same audience");
    this.checkReplaces(fields.supersedes, page, who);
    let next: string;
    try {
      next = setSupersedes(at.text, fields.supersedes);
    } catch (err) {
      throw err instanceof WriteError ? new ToolError("invalid", err.message) : err;
    }
    if (next === at.text) throw new ToolError("invalid", `\`${id}\` says that already: nothing to change`);
    const { add = [], remove = [] } = fields.supersedes;
    const says = [add.length && `replaces ${add.join(", ")}`, remove.length && `no longer replaces ${remove.join(", ")}`].filter(Boolean).join("; ");
    const answer = await this.commitToDraftPr(lander, pr, { id, path: page.path, content: next }, `docs(${id}): ${says}\n\n${reason.trim()}`);
    this.redrafted(id, at.text, next);
    return { id, path: page.path, ...answer };
  }

  /**
   * A new text for a page this session drafted, still in its PR. Only over what the session last put there: an agent can't read
   * a page no checkout has, so over anyone else's words it would write what it never saw.
   */
  private async rewriteDraft(lander: GitHubLander, pr: OwnDraftPr, page: Page, current: string, given: string, reason: string) {
    const { id, path } = page;
    checkDraftBody(given);
    if (page.status === "canonical")
      throw new ToolError("invalid", `\`${id}\` was opened verified in PR #${pr.number}: its text is what was said to be true, so it can't be changed from here. Change it on GitHub, or once that PR is merged`);
    this.refuseLeak("propose_edit", page.acl, "target pages with the same audience");
    const mine = this.made.get(id);
    if (mine?.hash !== hashOf(current))
      throw new ToolError("invalid", `the text of \`${id}\` in PR #${pr.number} isn't what this session last put there, so a new one could take out someone's words: change it on GitHub, or once that PR is merged`);
    const next = replaceBody(current, draftBody(mine.lead, given));
    if (next === current) throw new ToolError("invalid", `\`${id}\` says that already: nothing to change`);
    const length = lengthChange(page.body, splitFrontmatter(next).body);
    // The PR's own text says how long the page was: the commit says what became of it.
    const answer = await this.commitToDraftPr(lander, pr, { id, path, content: next }, `docs(${id}): new text for the draft\n\n${reason.trim()}${length ? `\n\nLength: ${saidLength(length)}` : ""}`);
    this.redrafted(id, current, next);
    return { id, path, ...answer, ...noted(this.askShorter(shownWords(given), "github")) };
  }

  /** Notes that this session changed a page it drafted, whose file was `from`, to `to`. One it didn't write, or that someone changed since, stays theirs. */
  private redrafted(id: string, from: string, to: string): void {
    const mine = this.made.get(id);
    if (mine?.hash === hashOf(from)) this.made.set(id, { ...mine, hash: hashOf(to) });
  }

  /** The pages `ids` name, for a page for `acl`'s readers to list as replaced: ones the caller can see, and its readers too. */
  private replaceable(ids: readonly string[], acl: string, who: Identity, is: "is" | "would be"): Page[] {
    return [...new Set(ids)].map((id) => {
      const page = this.resolve(id, who);
      // Taking a team's page, or refusing it by name, tells the session that it's there.
      this.taint([page]);
      if (page.acl !== ACL_INTERNAL && page.acl !== acl)
        throw new ToolError("forbidden", `\`${page.id}\` is only for @${this.repo.config.github.org}/${page.acl}: a page for other readers (this one ${is} \`${acl}\`) can't name it in \`supersedes\``);
      return page;
    });
  }

  /** What `frontmatter.supersedes` adds to `page`'s list, before anything is written: only what `who` is shown. What it takes off is applyProposal's to check. */
  private checkReplaces({ add = [] }: NonNullable<FieldChanges["supersedes"]>, page: Page, who: Identity): void {
    if (add.includes(page.id)) throw new ToolError("invalid", `\`${page.id}\` can't replace itself`);
    this.replaceable(add, page.acl, who, "is");
  }

  /**
   * A text change applied to `current`, the page as the branch it goes on has it: the caller's
   * `edits`, `body`, `content` or `append`, then `frontmatter`, with every check that reads the
   * text (hidden links, the frontmatter, the placeholder, the polish guard). Returns the new text,
   * the fields it changed, the polish guard's summary, and the files it names anew. `seen`: the caller
   * was held to the version they were shown, and it's `current` (a restore), so what it replaces isn't
   * unread. `files`: `fields.sources`, looked up.
   *
   * `main`: the page as the default branch has it, where `current` is the caller's own open PR's. What the page
   * hides from them is judged by it alone: the rest they wrote, and a refusal over a page that it names would
   * say that the page is there, where one that isn't is taken. `path`: where the change leaves the page, whose collection its `fields` are of.
   */
  private applyProposal(page: Page, who: Identity, args: ProposalText, fields: FieldChanges | undefined, current: string, seen = false, files?: FilesFound, main = current, path = page.path): { next: string; changedFields: string[]; checked: string | undefined; named?: FilesNamed } {
    // A link the caller can't see shows in `read` as a placeholder. Checked before
    // anything is applied, so neither a refusal nor whether an edit matched can tell
    // the caller anything about it. On such a page no whole new body or file is taken,
    // and no polish: written from the redacted view, they would overwrite or drop those
    // links, and a polish refusal would name them. `edits`, an append and `frontmatter` are.
    // An append alone adds to the page as it is on the default branch, and writes nothing
    // else: as before `frontmatter`, nothing of the rest is checked, the frontmatter included.
    if (args.append !== undefined && !fields) return { next: `${current.replace(/\s*$/, "")}\n\n${args.append.trim()}\n`, changedFields: [], checked: undefined };
    const { data } = splitFrontmatter(current);
    const { data: own, body: ownBody } = splitFrontmatter(main);
    // As `read` shows it: links to hidden repo pages and, when the mirror is served,
    // to hidden mirrored pages.
    const hidesLinks = this.pageText(page, who, ownBody) !== ownBody;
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
    if (args.content !== undefined && !own)
      throw new ToolError("invalid", "this page's frontmatter on the default branch can't be read, so a whole new `content` can't be checked against it; propose the change with `edits` instead");
    if (args.content !== undefined && this.frontmatterHides(page, who, own!, main))
      throw new ToolError(
        "invalid",
        "this page's frontmatter names pages you can't see, so a whole new `content` written from your view would drop them; propose the text with `body` or `edits`, and fields with `frontmatter`, instead",
      );
    // The same for the description, as the default branch has it: one the caller sees
    // redacted can't be replaced from that view. Only a string is compared: pageText reads
    // the page's body when given none.
    const description = own?.description;
    if (fields && "description" in fields && typeof description === "string" && this.pageText(page, who, description) !== description)
      throw new ToolError("invalid", "this page's description links to a page you can't see, so it can't be replaced from your view");
    // And the title: shown redacted (`titleOf`), it can't be replaced from that view either.
    const title = own?.title;
    if (fields && "title" in fields && typeof title === "string" && this.pageText(page, who, title) !== title)
      throw new ToolError("invalid", "this page's title links to a page you can't see, so it can't be replaced from your view");
    // And where its truth lives, set or taken away.
    const truth = own?.source_of_truth;
    if (fields && "source_of_truth" in fields && typeof truth === "string" && this.pageText(page, who, truth) !== truth)
      throw new ToolError("invalid", "this page's `source_of_truth` is a page you can't see, so it can't be replaced from your view");
    const theirs = fields?.fields && own ? this.fieldsHidden(page, who, writtenFields(main, own).fields ?? {}) : [];
    for (const name of theirs)
      if (Object.hasOwn(fields!.fields!, name)) throw new ToolError("invalid", `this page's \`fields.${name}\` names a page you can't see, so it can't be replaced from your view`);
    if (!seen) this.refuseUnread(page, args, current);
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
        const from = head(unset) === head(current) ? "main" : "edits";
        next = setFields(next, fields, undefined, from);
        if (files) next = setSources(next, files, from);
        // One the page lists that they can't see is refused as one it doesn't list.
        const kept = [own?.supersedes ?? []].flat().filter((id) => !this.showsId(id, who));
        if (fields.supersedes) next = setSupersedes(next, fields.supersedes, from, undefined, kept);
        if (fields.fields) next = setPageFields(next, fields.fields, this.collectionToSet(path, page.acl, who), from);
        const [was, now] = [data ?? {}, splitFrontmatter(next).data ?? {}];
        const [had, has] = [writtenFields(current, was).fields ?? {}, writtenFields(next, now).fields ?? {}];
        changedFields = [...Object.keys(fields).filter((k) => k !== "fields" && !isDeepStrictEqual(was[k], now[k])), ...Object.keys(fields.fields ?? {}).filter((name) => !isDeepStrictEqual(had[name], has[name])).map((name) => `fields.${name}`)].sort();
        // Only where these fields made it so: what the page said already is lint's to say.
        if (now.source_of_truth === "code" && ["source_of_truth", "sources"].some((k) => changedFields.includes(k))) {
          const named = parseSources(now.sources ?? []);
          if ("problem" in named || !named.sources.length) throw new WriteError(CODE_NAMES_NO_FILE);
        }
      }
      assertProtectedFieldsUnchanged(current, next);
    } catch (err) {
      // An agent reads a page with a change waiting as its verified version, which the file isn't.
      const denied = this.repo.config.policy.include_stale === "denied";
      const waiting = !args.edits || !this.repo.verified?.has(page) ? "" : denied
        ? `; ${changeWaits(page)}, and ${CHANGE_WITHHELD}, so its file isn't the verified version \`read\` returns: use \`append\`, or ask someone on its owning team (${page.owner_team}) to make the change in the web app`
        : `; ${changeWaits(page)}, so its file isn't the verified version \`read\` returns: \`read\` it with \`include_stale\` for the file's text (\`draft_content\`), and edit that`;
      throw new ToolError("invalid", `${(err as Error).message}${waiting}`);
    }
    // An edit that writes the placeholder would leave it where a reader expects a link.
    // Each edit's own text is checked: a total could balance a literal one removed. Over their own PR
    // it's always asked, since the version of it they're shown (`ui_pr_page`) is redacted too. A whole new text
    // may only keep lines as they were: a total would let one take the place of a literal one it leaves out.
    const writes = args.body !== undefined || args.content !== undefined
      ? !keepsPlaceholders(next, current)
      : (args.edits ?? []).some((e) => e.new.includes(RESTRICTED)) || count(next, RESTRICTED) > count(current, RESTRICTED);
    if ((hidesLinks || current !== main) && writes)
      throw new ToolError("invalid", `the proposal contains \`${RESTRICTED}\`, which \`read\` shows in place of a link you can't see; writing it would replace that link. Leave those parts out: use \`edits\` and change only the text around them`);
    // A polish keeps the frontmatter byte for byte and every link target, so the page
    // stays as valid as it was: lint's page checks read only those.
    if (args.polish) {
      const changes = polishChanges(current, next);
      if (changes.length)
        throw new ToolError("invalid", `a polish must not change what the page says, but this one ${changes.slice(0, 8).join("; ")}${changes.length > 8 ? `; and ${changes.length - 8} more` : ""}. Keep those as they are, or propose it as an ordinary edit`);
      checked = polishSummary(current);
    }
    const had = parseSources(data?.sources ?? []);
    const named = files && { add: files.add.filter((a) => "problem" in had || !had.sources.some((s) => sameSource(s, a))), remove: files.remove, day: files.day };
    return { next, changedFields, checked, named };
  }

  /**
   * Each of `files` at the commit it's named by, or a refusal naming each that can't be and why: the same
   * for a repository that isn't there and one the caller can't read.
   */
  private async nameFiles(lander: GitHubLander, files: readonly SourceFile[], day: string | null): Promise<NamedSource[]> {
    const found = await nameSources(files, lander.gh, this.sourceRules(), day);
    const not = found.filter((f): f is NotNamed => "why" in f);
    if (not.length)
      throw new ToolError(not.every((f) => f.why === SOURCE_REASONS.noAnswer) ? "unavailable" : "invalid", `can't name ${not.map((f) => `${codeSpan(f.path)} in ${codeSpan(f.repo)} (${f.why})`).join("; ")}`);
    return found as NamedSource[];
  }

  /**
   * `frontmatter.sources`, before anything is written. A file is named as it stood on the day the page was
   * last verified, by the page's file on the default branch or its record on the records branch, both
   * read now: the checkout may have neither yet, and an older day would report a change the page's owners
   * have checked it against. Read again once the files are looked up, which takes a while: a day that moved
   * meanwhile starts it over, once.
   */
  private async findFiles({ who, page, lander }: WriteContext, { add = [], remove = [] }: NonNullable<FieldChanges["sources"]>): Promise<FilesFound> {
    if (lander.kind !== "github") throw new ToolError("invalid", NO_FILES_HERE);
    // The answer is something of the page, whatever it is: the day it was verified, what changed since,
    // whether it names a file.
    this.taint([page]);
    if (remove.length) {
      // One that `ui_sources` doesn't show the caller is never said to be there.
      const shown = await shownSources(remove, lander.gh, this.sourceRules(page, who));
      if (shown.includes(false)) throw new ToolError("invalid", NOT_NAMED);
    }
    const dated = async () => {
      const file = await lander.tree.file(page.path, lander.base);
      if (!file || !samePage(file.text, page)) throw stalePage(page, lander);
      const there = parsePage(page.path, file.text) as Page;
      const kept = await lander.tree.file(recordPath(page.id), RECORDS_BRANCH);
      const record = kept && parseRecord(Buffer.from(kept.text, "utf8"));
      const counts = record && recordCounts(there, record, formatDate(utcToday(this.now()))) && record.verified > there.last_verified;
      return { fileDate: there.last_verified, day: there.status === "draft" ? null : counts ? record.verified : there.last_verified };
    };
    let at = await dated();
    for (let again = false; ; again = true) {
      const named = await this.nameFiles(lander, add, at.day);
      const now = await dated();
      if (now.day === at.day && now.fileDate === at.fileDate) return { add: named, remove: [...remove], ...at };
      if (again) throw new ToolError("unavailable", `\`${page.id}\` was verified while the files were looked up; try again`);
      at = now;
    }
  }

  /**
   * Local mode: refuses an agent's whole new text over `current`, the page's file, where a change
   * waits in it that the text wasn't written from. `read` gives an agent the verified version, so
   * the change would go unseen, and over a draft nothing keeps what a write replaces. A `body` may
   * replace the file's text this session was last given (`draft_content`). A `content` never: it
   * replaces the frontmatter too, and `read` shows only some of the file's (`draft_frontmatter`).
   * Whether one waits is read from the disk, under the write's lock: another agent's write may have
   * landed since the load. A copy that doesn't stand for the page (`servedCopy`) counts: the file
   * still holds a change nobody verified.
   */
  private refuseUnread(page: Page, args: ProposalText, current: string): void {
    const whole = args.content !== undefined ? "content" : args.body !== undefined ? "body" : null;
    if (!whole || !this.localMode() || this.surface === "http") return;
    if (statusOf(current) !== "draft" || !("bytes" in copyNow(this.root, page.id))) return;
    if (whole === "body" && this.textGiven.get(page.id) === gitBlobSha(Buffer.from(current, "utf8"))) return;
    if (this.repo.config.policy.include_stale === "denied")
      throw new ToolError("invalid", `${changeWaits(page)}, and ${CHANGE_WITHHELD}, so a whole new text can't be written over it: use \`append\`, or \`edits\`, which keep the rest of the page, or ask someone on its owning team (${page.owner_team}) to rewrite it in the web app`);
    const how = (text: string) => `\`read\` it with \`include_stale: true\` and write ${text} from its \`draft_content\`, the file's text as it is now, or use \`edits\` or \`append\`, which keep the rest of the page`;
    throw new ToolError(
      "invalid",
      whole === "body"
        ? `${changeWaits(page)}, and a whole new \`body\` would replace it: ${how("the `body`")}`
        : `${changeWaits(page)}, and a whole new \`content\` would replace it and the frontmatter, which \`read\` doesn't show in full: ${how("a `body` (and set fields with `frontmatter`)")}`,
    );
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
    files: FilesFound | undefined,
  ) {
    const { who, page, lander } = ctx;
    const base = lander.base;
    const repo = this.current();
    const org = repo.config.github.org;
    const textChange = args.edits !== undefined || args.body !== undefined || args.content !== undefined || args.append !== undefined || fields !== undefined;
    let dest: string | undefined;
    if (args.move_to !== undefined) {
      const root = repo.config.knowledge_root;
      const d = checkDestination(root, fromRoot(root, args.move_to), page.path);
      if ("refused" in d) throw new ToolError("invalid", d.refused);
      // The page stays its owners': CODEOWNERS must give its new place to the same team.
      const own = resolveTeamOwner(repo.codeowners, d.path, org);
      if (!own.ok || own.team !== page.owner_team)
        throw new ToolError("invalid", `CODEOWNERS ${own.ok ? `assigns @${org}/${own.team}` : "assigns no single team"} \`${d.path}\`, not @${org}/${page.owner_team}: move it where @${org}/${page.owner_team} owns`);
      dest = d.path;
      // The copies (local mode) a move rewrites are chosen from this load: one that saw a page or
      // copy change while it read served none, so it can't say which. Refused before anything is read.
      if (lander.kind === "folder" && repo.copiesUnsettled) throw stalePage(page, lander);
    }
    const stale = (p: Pick<Page, "id"> = page) => stalePage(p, lander);
    const same = (text: string | undefined, p: Page = page) => samePage(text, p);
    // What building found, for the PR's title and body and the answer.
    const done = { changedFields: [] as string[], checked: undefined as string | undefined, linked: [] as Page[], attached: [] as string[], textChanged: false, status: null as string | null, copies: [] as CopyOp[], named: undefined as FilesNamed | undefined, length: null as LengthChange | null, cut: null as string | null, elsewhere: (() => []) as Elsewhere };

    /** The files, from commit `ref` read through `tree` (where `current` is the page), checked against `main` (the default branch's page). */
    const build = async (tree: RepoTree, ref: string, current: string, main: string): Promise<FileChange[]> => {
      const changes: FileChange[] = [];
      let next = current;
      if (files && dateOf(main) !== files.fileDate) throw stale();
      if (textChange) {
        const r = this.applyProposal(page, who, args, fields, current, false, files, main, dest);
        [next, done.changedFields, done.checked, done.named, done.length] = [r.next, r.changedFields, r.checked, r.named, lengthOf(current, r.next)];
        done.cut = this.askToCut(page, who, args, main, done.length);
      }
      done.textChanged = next !== current;
      done.elsewhere = this.elsewhere(page, main, current, next);
      const finalPath = dest ?? page.path;
      const dir = assetsDir(finalPath);
      let uploadsLeft = uploads;
      // Where a move takes each file: the page's links, the linking pages' and the copies' follow it.
      let moves: Map<string, string> | undefined;
      let moveCopies: CopyOp[] = [];
      const follow = (text: string, to: string, by: ReadonlyMap<string, string>) => {
        const head = text.slice(0, frontmatterSpan(text)?.bodyStart ?? 0);
        const r = rewriteLinks(text.slice(head.length), page.path, to, by);
        return "refused" in r ? r : { text: head + r.body };
      };
      // The page as it was, its links rewritten for where a move takes it.
      let followed: ReturnType<typeof follow> = { text: current };
      if (dest) {
        const assets = await this.attachmentsAt(tree, ref, page);
        await this.destinationFree(tree, ref, base, dest);
        // An upload of a name the attachments already have: the same bytes move with them; others can't.
        uploadsLeft = uploads.filter((u) => {
          const there = assets.find((a) => a.rel === u.name);
          if (!there) return true;
          if (there.sha === gitBlobSha(u.bytes)) return false;
          throw new ToolError("invalid", `\`${posix.basename(assetsDir(page.path))}/${u.name}\` already exists; give the file another name`);
        });
        moves = planMoves(page.path, dest, assets.map((a) => a.path), uploads.map((u) => u.name));
        const linkers = linkingPages(repo, who, moves);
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
        if (lander.kind === "folder") {
          const { ops, refused } = this.copiesForMove(repo, who, moves, page.id);
          const [stop] = refused;
          if (stop) throw new ToolError("invalid", "link" in stop ? `${this.linkRefused(stop, who)}: change it first, or move the page by hand` : stop.text);
          moveCopies = ops;
        }
        const files = 2 + 2 * assets.length + uploadsLeft.length + linkers.length + moveCopies.length;
        if (files > MAX_PR_FILES) throw new ToolError("invalid", `this move would change ${files} files, and a Docsworth PR changes at most ${MAX_PR_FILES}: move it by hand`);
        // The page's own links, for its new place.
        const own = follow(next, dest, moves);
        followed = follow(current, dest, moves);
        if ("refused" in own) throw new ToolError("invalid", `a link on \`${page.id}\` (${this.linkShown(page, who, own)}) can't be rewritten for its new place: change it first, or move the page by hand`);
        next = own.text;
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
            if ("refused" in followed) throw new ToolError("invalid", `a link on \`${page.id}\` (${this.linkShown(page, who, followed)}) can't be rewritten for its new place: change it first, or move the page by hand`);
            done.copies.push({ id: page.id, fresh: Buffer.from(followed.text, "utf8") });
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
      this.refuseShownIn(page, who, current, next, { path: finalPath, text: "refused" in followed ? current : followed.text });
      if (!changes.length) throw new ToolError("invalid", EMPTY_CHANGE);
      return changes;
    };

    // By the page as the caller sees it here: what the change itself sets fits where it goes.
    const unshown = dest ? this.fieldsLeft(page, who, dest) : [];
    if (unshown.length) this.fieldsSaid(page, who);
    const leaves = unshown.length > 0 && FIELDS_LEFT;
    const unshownToAll = dest ? this.fieldsLeft(page, who, dest, true) : [];
    const what = () => [...(dest ? [`move to ${posix.relative(repo.config.knowledge_root, dest)}`] : []), ...(done.textChanged ? ["proposed edit"] : []), ...(done.attached.length ? ["attach files"] : [])].join(", ");
    const commitMessage = () => `docs(${page.id}): ${what()}\n\n${args.reason.trim()}`;
    const answer = (pr: { pr_url: string; pr_number: number; branch: string; note?: string }) => {
      // What it says of the pages it updated is theirs: it names them, so the session is tainted with them.
      this.taint(done.linked);
      const said = {
        ...pr,
        ...(dest ? { moved: { from: page.path, to: dest }, links_updated: done.linked.map((p) => p.id) } : {}),
        ...(unshown.length ? { fields_unshown: unshown } : {}),
        ...(done.attached.length ? { attached: done.attached } : {}),
        ...namedAnswer(done.named),
        ...noted(pr.note, leaves, done.cut),
      };
      return this.withSaid(said, who, done.elsewhere);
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
        await updatePr(gh, { repo: repoSlug, baseBranch: base, prNumber: pr.number, branch: pr.branch, head: pr.head, pageId: page.id, changes, commitMessage: withCredit(commitMessage(), lander.trailers(this.byAgent)) });
      } catch (err) {
        if (err instanceof PrUpdateError) throw new ToolError("unavailable", err.message);
        throw err;
      }
      return { ...answer({ pr_url: pr.url, pr_number: pr.number, branch: pr.branch }), updated: true };
    }

    const landed = await this.landMany(lander, {
      agent: this.byAgent,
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
                ...(unshownToAll.length ? ["", `**Fields that may not be shown there:** ${unshownToAll.join(", ")}. The page keeps them; a page's fields are shown only in a collection that has them.`] : []),
              ]
            : []),
          ...lengthLines(done.length),
          ...(done.attached.length ? ["", `**Attached:** ${done.attached.map((n) => codeSpan(n)).join(", ")}`] : []),
          "",
          "**Reason given:**",
          "",
          args.reason.trim(),
          ...(done.changedFields.length ? ["", `**Fields changed:** ${done.changedFields.join(", ")}`] : []),
          ...namedLines(done.named),
          ...saidLines(done.elsewhere(ANYONE)),
          "",
          `_${this.openedFrom("propose_edit", who.login)}. Nothing merges without owner review._`,
        ].join("\n"),
      draft: args.draft,
    });
    if (landed.kind === "applied") {
      this.taint(done.linked);
      const now = { ...page, path: dest ?? page.path };
      const said = {
        id: page.id,
        path: now.path,
        ...appliedAnswer(landed, done.status),
        ...(dest ? { moved: { from: page.path, to: dest }, links_updated: done.linked.map((p) => p.id) } : {}),
        ...(unshown.length ? { fields_unshown: unshown } : {}),
        ...(done.attached.length ? { attached: done.attached } : {}),
        ...noted(leaves, done.copies.some((c) => "keep" in c || "fresh" in c) && waitingNote(now, pageStatus(now, this.repo, this.now())), done.cut),
      };
      return this.withSaid(said, who, done.elsewhere);
    }
    return answer(prAnswer(landed));
  }

  /**
   * Move folder `from` to `to` (move-folder.ts): every page in it the caller can see, with its
   * attachments, and the links to them, in one pull request, or in the folder. Without `seen`, or
   * where what it names isn't what would move now, or something stops it, nothing is written and the
   * answer is the preview. The preview names internal pages alone, and counts the rest, unless `all`,
   * which taints with what it adds. It never says that a folder holds a page the caller can't see:
   * one holding only those isn't there.
   */
  async uiMoveFolder(args: { from: string; to: string; reason?: string; all?: boolean; seen?: string }): Promise<
    | (ReturnType<KnowledgeService["movePreview"]> & { changed?: true })
    | ((ReturnType<typeof prAnswer> | { applied: true; history: string | null }) & { to: string; moved: { pages: number; attachments: number; linking: number } })
  > {
    const { who, lander } = await this.newWriteContext("ui_move_folder");
    const repo = this.current();
    const root = repo.config.knowledge_root;
    const { rel, dir: from } = this.folder(args.from, repo);
    if (rel === ".") throw new ToolError("invalid", "the knowledge root itself can't be moved");
    // Hidden and unknown alike, before anything is said of `to`.
    if (!visiblePages(repo, who).some((p) => p.path.startsWith(`${from}/`))) throw new ToolError("not_found", `no directory \`${rel}\``);
    const dest = checkFolder(root, from, fromRoot(root, args.to));
    if ("refused" in dest) throw new ToolError("invalid", dest.refused);
    const to = dest.path;
    const under = posix.relative(root, to);
    const reason = args.reason?.trim();
    if (args.seen !== undefined && !reason) throw new ToolError("invalid", "a reason is required");

    const local = lander.kind === "folder";
    // The copies (local mode) are chosen from this load, which must say which there are.
    if (local && repo.copiesUnsettled) throw new ToolError("unavailable", changedOnDisk(rel));
    let copies: CopyOp[] = [];
    const plan = async (ref: string, tree: RepoTree): Promise<FolderMove> => {
      let move: FolderMove;
      try {
        move = await planFolderMove({
          repo,
          who,
          from,
          to,
          tree,
          ref,
          base: lander.base,
          local,
          same: samePage,
          templates: this.templatesNow(repo),
          ...(local
            ? {
                copies: (moves: ReadonlyMap<string, string>, movesOf: MovesOf) => {
                  const c = this.copiesForMove(repo, who, moves, rel, movesOf);
                  copies = c.ops;
                  return { changed: c.changed, problems: c.refused };
                },
              }
            : {}),
        });
      } catch (err) {
        if (err instanceof MoveStopped) throw new ToolError("unavailable", err.message);
        throw err;
      }
      return move;
    };

    if (args.seen === undefined) {
      const [move, prs] = await Promise.all([local ? lander.look(plan, rel).catch(landingError) : lander.look(plan), this.prsOn(who, repo, from)]);
      return this.movePreview(repo, who, { rel, to, move, prs, all: args.all === true });
    }

    // What stops the write once its commit is known: shown, not thrown.
    const built: { move?: FolderMove; stopped?: true } = {};
    const slug = under.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 60);
    const n = (count: number, what: string) => `${count} ${what}${count === 1 ? "" : "s"}`;
    let landed: Landed;
    try {
      landed = await this.landMany(lander, {
        agent: this.byAgent,
        verb: "move",
        // In a folder, only a refusal names it.
        pageId: local ? rel : slug,
        changes: async (at, tree) => {
          this.beforeBuild?.();
          const move = (built.move = await plan(at, tree));
          // Who sees a page and who owns it are as the load it was planned from says: another by now may say otherwise. A folder's is held by its lock.
          if (!local && this.current() !== repo) throw new ToolError("unavailable", "the pages changed while this was read; try again");
          if (move.seen !== args.seen || move.problems.length || move.disowned.length) {
            built.stopped = true;
            throw new Error("not what was shown");
          }
          const leaking = this.leaksInto([...move.pages.map((m) => m.page), ...move.linking]);
          if (leaking.length)
            throw new ToolError("forbidden", `this tab read pages restricted to ${leaking.map((a) => `@${repo.config.github.org}/${a}`).join(", ")}, so it can't move pages that others read, or change the links in them: reload it, then move the folder`);
          return move.changes;
        },
        ...(local ? { copies: () => copies } : {}),
        how: { inline: true, tree: () => built.move!.tree() },
        commitMessage: () => `docs: move ${rel} to ${under}\n\n${reason}`,
        // GitHub refuses a title of more than 256 characters; the body has both paths whole.
        title: () => {
          const title = [...`Move folder: ${rel} → ${under}`];
          return title.length > 250 ? `${title.slice(0, 249).join("")}…` : title.join("");
        },
        body: () => {
          const { pages, attachments, linking } = built.move!;
          const org = repo.config.github.org;
          const named = this.movedCollections(rel, who).map((t) => t.collection.folder);
          return [
            `**Moved:** ${codeSpan(from)} → ${codeSpan(to)}: ${n(pages.length, "page")}${attachments ? ` and ${n(attachments, "attachment")}` : ""}`,
            "",
            ...pages.map((m) => `- \`${m.page.id}\`, owned by @${org}/${m.page.owner_team}: ${codeSpan(m.page.path)} → ${codeSpan(m.to)}`),
            ...(linking.length ? ["", `**Links updated in:** ${linking.map((p) => codeSpan(p.path)).join(", ")}`] : []),
            ...(named.length ? ["", `**Named in \`.knowledge/config.yaml\`:** ${named.map((f) => codeSpan(f)).join(", ")}, under \`collections\`. Its pages' fields aren't shown until the config names the new folder.`] : []),
            "",
            // The same words whatever the folder holds: a count would say it holds a hidden page.
            `Only pages @${who.login} can see in Docsworth move, with their attachments; anything else in the folder stays. Links written as raw HTML or as docs-site URLs, and links in pages @${who.login} can't see, aren't rewritten here; \`docsworth lint\` reports any left broken.`,
            "",
            "**Reason given:**",
            "",
            reason,
            "",
            `_${this.openedFrom(null, who.login)}. Nothing merges without owner review._`,
          ].join("\n");
        },
      });
    } catch (err) {
      if (!built.stopped) throw err;
      // Read again from the start: in a folder, taking the lock may itself have recorded a change made by hand.
      const now = await this.uiMoveFolder({ from: args.from, to: args.to, all: args.all });
      return { ...now, ...("preview" in now && now.seen !== args.seen ? { changed: true as const } : {}) };
    }
    // Counts alone: an answer that named a team's page would taint the tab that moved it.
    const { pages, attachments, linking } = built.move!;
    const moved = { pages: pages.length, attachments, linking: linking.length };
    return { ...(landed.kind === "applied" ? { applied: true as const, history: landed.history } : prAnswer(landed)), to: under, moved };
  }

  /** The teams whose pages this session read that not every one of `pages` is for: what a write to them all would carry. */
  private leaksInto(pages: readonly Page[]): string[] {
    const acls = new Set(pages.map((p) => p.acl));
    return [...this.tainted].filter((t) => [...acls].some((a) => a !== t));
  }

  /** The open Docsworth PRs on the pages in `from` that the caller can see, by the pages each touches, as `ui_page_prs` lists them; null in local mode. */
  private async prsOn(who: Identity, repo: Repo, from: string): Promise<null | { checked: false; why: string } | { checked: true; found: { pr: OurPull; pages: Page[] }[]; truncated: boolean }> {
    const gh = this.identity.github;
    const repoSlug = repo.config.github.repo;
    if (!gh || !repoSlug) return null;
    let ours: Awaited<ReturnType<typeof this.openOurs>>;
    try {
      ours = await this.openOurs(gh, repoSlug, await this.baseBranch(gh, repoSlug));
    } catch (err) {
      try {
        return { checked: false, why: this.pullsRefused(err, repoSlug, "ui_move_folder") };
      } catch (e) {
        if (e instanceof ToolError) return { checked: false, why: e.message };
        throw e;
      }
    }
    const inside = new Map(visiblePages(repo, who).filter((p) => p.path.startsWith(`${from}/`)).map((p) => [p.path, p]));
    const found = ours.found.flatMap((pr) => {
      const paths = (pr.files ?? []).flatMap((f) => [f.filename, ...(f.previous_filename ? [f.previous_filename] : [])]);
      const pages = new Set(paths.flatMap((p) => inside.get(p) ?? (this.besideVisible(p, who) ? (inside.get(attachmentOwner(p) ?? "") ?? []) : [])));
      return pages.size ? [{ pr, pages: [...pages] }] : [];
    });
    return { checked: true, found, truncated: ours.more };
  }

  /** The collections `who` is told of that the config has at the folder `rel` or in it: a move of it leaves the config naming a folder that's gone. */
  private movedCollections(rel: string, who: Identity): Told[] {
    return this.collectionsFor(who).filter(({ collection: { folder } }) => folder === rel || folder.startsWith(`${rel}/`));
  }

  /** What a folder's move would do, as the caller may be told: internal pages by name, or, with `all`, every page they can see. */
  private movePreview(
    repo: Repo,
    who: Identity,
    { rel, to, move, prs, all }: { rel: string; to: string; move: FolderMove; prs: Awaited<ReturnType<KnowledgeService["prsOn"]>>; all: boolean },
  ) {
    // After the last await: who may see a page is as the repo is now, or nothing is said of it.
    if (this.current() !== repo) throw new ToolError("unavailable", "the pages changed while this was read; try again");
    const root = repo.config.knowledge_root;
    const quiet = (p: Page) => all || this.sameAudience(p, ACL_INTERNAL, who);
    const pages = move.pages.filter((m) => quiet(m.page));
    const linking = move.linking.filter(quiet);
    const problems = move.problems.map((p) => {
      const named = "link" in p ? this.teamsNamed(p.page, who, linkProbe(p.link), this.pageText(p.page, who, linkProbe(p.link))) : [];
      return { text: "link" in p ? `${this.linkRefused(p, who)}: change it first` : p.text, named, shown: p.page === null || (quiet(p.page) && (all || !named.length)) };
    });
    const told = problems.filter((p) => p.shown);
    const disowned = move.disowned.filter(quiet);
    // Every other page they can see, where it will be. One not told of can only make the lines below one for each page.
    const others = [...visiblePages(repo, who).filter((p) => !move.moves.has(p.path)).map((page) => ({ page, to: page.path })), ...move.pages.filter((m) => !quiet(m.page))];
    const listed = prs?.checked ? prs.found.filter((f) => f.pages.some(quiet)) : [];
    // What the config says of the folder stays as it is: a collection it names there, and so its pages' fields.
    const named = this.movedCollections(rel, who).filter((t) => all || !t.teams.length);
    this.tell(named);
    const collections = named.map((t) => t.collection.folder);
    const unshown = pages.filter((m) => this.fieldsLeft(m.page, who, m.to, !all).length).length;
    this.taintShown([...pages.map((m) => m.page), ...linking], who);
    this.taint(told.flatMap((p) => p.named));
    return {
      preview: true as const,
      from: rel,
      // Sent back to move it.
      to: inFull(root, posix.relative(root, to)),
      ready: !move.problems.length && !move.disowned.length,
      // Whether this tab has read what some of these pages' readers may not: then it can't move them.
      reload: this.leaksInto([...move.pages.map((m) => m.page), ...move.linking]).length > 0,
      seen: move.seen,
      pages: pages.map((m) => ({ id: m.page.id, title: this.titleOf(m.page, who), path: posix.relative(root, m.page.path), to: posix.relative(root, m.to) })),
      others: move.pages.length - pages.length,
      attachments: move.attachments,
      linking: linking.map((p) => ({ id: p.id, title: this.titleOf(p, who) })),
      linking_others: move.linking.length - linking.length,
      files: move.files,
      teams: [...new Set([...pages.map((m) => m.page), ...linking].map((p) => p.owner_team))].sort(),
      problems: told.map((p) => p.text),
      problems_others: problems.length - told.length,
      owners: move.disowned.length
        ? {
            file: repo.codeowners.path,
            pages: disowned.length,
            others: move.disowned.length - disowned.length,
            lines: disowned.length ? ownerLines(repo, to, pages, others) : [],
          }
        : null,
      left: { links: move.left, templates: move.templates, ...(collections.length ? { collections } : {}), ...(unshown ? { fields: unshown } : {}) },
      prs: !prs?.checked
        ? prs
        : {
            checked: true as const,
            list: listed.map(({ pr: { pr, kind } }) => ({ number: pr.number, url: /^https:\/\//.test(pr.html_url) ? pr.html_url : null, kind, yours: this.opener(pr, who) })),
            others: prs.found.length - listed.length,
            truncated: prs.truncated,
          },
    };
  }

  /**
   * The verified copies a move rewrites (local mode): each moved page's, for its new place, and each
   * of the caller's visible pages whose copy links to a moved file, whether or not its draft does.
   * Run inside the folder's lock: the copies on disk must still be the ones the load chose from,
   * every visible page's, or the move is refused as changed on disk and the next load chooses
   * again. A hidden page's copy is neither read nor rewritten, as a hidden page isn't. `refused`: the
   * links in a copy that can't be kept, or a copy that isn't text. `changed`: every page whose copy is either, with that copy's
   * blob. `what` is what moves, for a refusal to name; `movesOf`, a folder's move's reading of a text's links.
   */
  private copiesForMove(repo: Repo, who: Identity, moves: ReadonlyMap<string, string>, what: string, movesOf: MovesOf = () => moves): { ops: CopyOp[]; refused: MoveProblem[]; changed: { page: Page; blob: string }[] } {
    const visible = visiblePages(repo, who);
    const now = copyBlobs(this.root);
    for (const v of visible) if (now.get(v.id) !== repo.copyBlobs?.get(v.id)) throw new ToolError("unavailable", changedOnDisk(what));
    const ops: CopyOp[] = [];
    const refused: MoveProblem[] = [];
    const changed: { page: Page; blob: string }[] = [];
    for (const v of visible) {
      if (!repo.verified?.has(v)) continue;
      const there = copyNow(this.root, v.id);
      if (!("bytes" in there)) throw new ToolError("unavailable", changedOnDisk(what));
      const text = there.bytes.toString("utf8");
      const head = text.slice(0, frontmatterSpan(text)?.bodyStart ?? 0);
      const body = text.slice(head.length);
      if (!moves.has(v.path) && !linksTo(body, v.path, moves)) continue;
      const r = rewriteLinks(body, v.path, moves.get(v.path) ?? v.path, movesOf(v, body));
      if ("refused" in r) refused.push({ page: v, link: r, copy: true });
      // Read as UTF-8 and written back, any other bytes would be lost.
      else if (r.rewritten && gitBlobSha(Buffer.from(text, "utf8")) !== there.seen) refused.push({ page: v, text: `\`${v.id}\`'s verified version isn't UTF-8 text, so its links can't be rewritten: verify the page first` });
      else if (r.rewritten) ops.push({ id: v.id, rewrite: Buffer.from(head + r.body, "utf8"), expect: there.seen });
      if ("refused" in r || r.rewritten) changed.push({ page: v, blob: there.seen });
    }
    return { ops, refused, changed };
  }

  /** Which link a move can't keep, and where it is, as its page shows it to the caller. */
  private linkRefused({ page, link, copy }: LinkProblem, who: Identity): string {
    return `a link in \`${page.id}\`${copy ? "'s verified version" : ""} (${this.linkShown(page, who, link)}) can't be rewritten to follow the move`;
  }

  /** How a refusal names a link: as written, or as `[restricted page]` where the caller sees that. */
  private linkShown(page: Page, who: Identity, r: Extract<Rewrite, { refused: unknown }>): string {
    const probe = linkProbe(r);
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
  private async destinationFree(tree: RepoTree, ref: string, base: string, dest: string): Promise<void> {
    const root = this.current().config.knowledge_root;
    const moveTo = posix.relative(root, dest);
    const entries = await this.dirAt(tree, ref, posix.dirname(dest), [posix.basename(dest), posix.basename(assetsDir(dest))], "move the page");
    if (typeof entries === "string") throw new ToolError("invalid", `\`${posix.relative(root, entries)}\` on ${base} is a file, so \`${moveTo}\` can't go under it`);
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
    return this.besideOf(path, who) !== null;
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
    /** The pages it replaces, by id: each one the caller, and the new page's readers, can see. */
    supersedes?: string[];
    /** The files it describes: Docsworth looks each one's commit up. GitHub only. */
    sources?: SourceFileGiven[];
    /** Where its truth lives: `page`, `code` (the files in `sources`) or a link. */
    source_of_truth?: string;
    /** Its values for the fields of the collection it's put in. */
    fields?: Record<string, unknown>;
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
    checkDraftBody(args.body);
    let source: string | undefined;
    if (args.source_url !== undefined) {
      const url = URL.canParse(args.source_url) ? new URL(args.source_url) : null;
      if (!url || !/^https?:$/.test(url.protocol) || url.href.length > 2000 || /[\s<>]/.test(url.href)) throw new ToolError("invalid", "`source_url` must be an http or https URL");
      source = url.href;
    }
    if ((args.supersedes?.length ?? 0) > MAX_SUPERSEDES) throw new ToolError("invalid", `\`supersedes\` takes at most ${MAX_SUPERSEDES} page ids`);
    const files = parseSourceFiles(args.sources ?? [], "sources", this.current().config.github.repo);
    if ("problem" in files) throw new ToolError("invalid", files.problem);
    const truth = args.source_of_truth === undefined ? null : truthProblem(args.source_of_truth);
    if (truth) throw new ToolError("invalid", `\`source_of_truth\` ${truth}`);
    if (args.source_of_truth === "code" && !files.files.length) throw new ToolError("invalid", CODE_NAMES_NO_FILE);
    let fields: Record<string, Written | null> | undefined;
    try {
      fields = Object.keys(args.fields ?? {}).length ? checkPageFields(args.fields, "fields") : undefined;
    } catch (err) {
      throw new ToolError("invalid", (err as Error).message);
    }
    const { who, lander } = await this.newWriteContext("draft_page");
    if (files.files.length && lander.kind !== "github") throw new ToolError("invalid", NO_FILES_HERE);
    const verified = this.draftVerified(args, who, lander);
    const repo = this.current();
    const acl = args.acl ?? ACL_INTERNAL;
    if (acl !== ACL_INTERNAL && !who.teams.has(acl.toLowerCase()))
      throw new ToolError("forbidden", `a new page's \`acl\` must be \`internal\` or a team you're on, not \`${acl}\``);
    const replaces = this.replaceable(args.supersedes ?? [], acl, who, "would be");
    let collection: Collection | undefined;
    if (fields) {
      // Its name isn't known yet: one no file can have, which is in the same folder.
      const at = newPagePath(repo.config.knowledge_root, args.type, args.dir, "\0");
      if (at === null) throw this.badDir();
      collection = this.checkFit(fields, at, acl, who);
    }
    this.refuseLeak("draft_page", acl, "create pages with the same audience");
    const near = this.similarPages(args, acl, who, replaces);
    const words = shownWords(args.body);
    // Not of one opened verified: its user read it all, and vouched for it as it is.
    const long = verified ? null : this.askShorter(words, lander.kind);
    // Before any name is built: a refusal leaves nothing behind. A new page describes each file as it is now.
    const named: FilesNamed | undefined = files.files.length && lander.kind === "github" ? { add: await this.nameFiles(lander, files.files, null), remove: [], day: null } : undefined;
    // One PR for a team's pages: the caller's own draft PR, checked once, before any name is built.
    const into = args.pr_number !== undefined && lander.kind === "github" ? await this.ownDraftPr(lander, args.pr_number, who, { owner_team: args.owner_team, acl, verified }) : null;

    const today = formatDate(utcToday(this.now()));
    const slug = draftSlug(args.title);
    const lead = source ? `> Captured from <${source}> on ${today}. Review it before merging.\n\n` : "";
    const body = draftBody(lead, args.body);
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
        supersedes: replaces.map((p) => p.id),
        sources: named?.add,
        truth: args.source_of_truth,
        ...(fields ? { fields: { values: fields, of: collection! } } : {}),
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
      // Nor a name that takes it out of the collection its fields are of: `readme.md`, which the folder would open with, or a folder that's a collection too.
      if (collection && this.collectionOf(newPagePath(repo.config.knowledge_root, args.type, args.dir, stem)!, who)?.folder !== collection.folder) continue;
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
        if (p.kind === "bad_dir") throw this.badDir();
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
      const commitMessage = `docs(${built.id}): ${verified ? `new page, verified by @${who.login}` : "draft"}\n\n${args.reason.trim()}${replaces.length ? `\n\nReplaces: ${replaces.map((p) => p.id).join(", ")}` : ""}`;
      if (into) {
        const added = await this.addToDraftPr(lander as GitHubLander, into, built, commitMessage);
        if (added) this.made.set(built.id, { hash: hashOf(built.content), lead });
        if (added) return this.withNotes({ id: built.id, path: built.path, ...added, ...draftNamed(named, verified) }, long, near, "github");
        // Taken in the PR or on GitHub since the names were read: the next number, as a race at a write.
        taken.ids.add(built.id);
        taken.paths.add(built.path);
        if (++raced >= DRAFT_NAME_ATTEMPTS) break;
        continue;
      }
      const org = repo.config.github.org;
      try {
        const landed = await this.land(lander, {
          agent: this.byAgent,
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
            // As it was: a commit added later doesn't change this text, and says itself what it made of the length.
            `**Length when opened:** ${saidWords(words)}.`,
            "",
            // Owners as code: a mention would tell a team of a PR for a page it may not see.
            ...(replaces.length
              ? [
                  `**Replaces:** ${replaces.map((p) => `${codeSpan(p.id)} (${codeSpan(p.path)}, owned by \`@${org}/${p.owner_team}\`)`).join(", ")}. Once this page is canonical, agents given one of these are told to read this page first. One that's still canonical can be cited too until its owners set \`status: deprecated\` on it.`,
                  "",
                ]
              : []),
            "**Reason given:**",
            "",
            args.reason.trim(),
            ...(source ? ["", `**Source:** <${source}>`] : []),
            ...(near.listed.length
              ? [
                  "",
                  `**Close to what's already here:** ${near.listed.map((p) => `${codeSpan(p.id)} (${codeSpan(p.path)})`).join(", ")}. If this page replaces one of these, add its id to \`supersedes\` in this page's frontmatter before merging. If one already covers this, change that page instead.`,
                ]
              : []),
            ...(named ? ["", `**Files it describes**, each as it is now: ${named.add.map((a) => `${codeSpan(a.path)} in ${codeSpan(a.repo)} at \`${a.commit.slice(0, 7)}\``).join(", ")}.${verified ? "" : ` ${NAMED_ISNT_CHECKED}`}`] : []),
            "",
            verified
              ? `_${this.openedFrom("draft_page", who.login)}, who is on @${org}/${args.owner_team} and verified it. The page is \`status: canonical\`, so agents cite it once this is merged. Rename its id and file before merging if you like._`
              : `_${this.openedFrom("draft_page", who.login)}. The page is \`status: draft\`, so agents can't cite it until, once this is merged, a member of @${org}/${args.owner_team} verifies it (in the web app, the overview lists the drafts their teams own, and Verify is under the page's notice that it's a draft) and that verify PR is merged, which makes it canonical. Rename its id and file before merging if you like._`,
            "",
            "More pages can be added to this PR by `draft_page` with its `pr_number`: each commit names its page and the reason given.",
          ].join("\n"),
          draft: args.draft ?? true,
        });
        this.made.set(built.id, { hash: hashOf(built.content), lead });
        if (landed.kind === "applied") return this.withNotes({ id: built.id, path: built.path, ...appliedAnswer(landed, "draft") }, long, near, "folder");
        return this.withNotes({ id: built.id, path: built.path, ...prAnswer(landed), ...draftNamed(named, verified) }, long, near, "github");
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
   * The pages close to a new one for `acl`'s readers, closest first: those that may already cover its subject, or
   * come to disagree with it. Only pages it could say it replaces: `internal` or its own audience's, by their titles
   * too, so naming one shows nothing the new page's readers can't see. Judged as agents are served them, and against
   * one another alone, so a page left out changes nothing.
   *
   * Its PR lists the closest. The answer leaves out a page this session was given as it is now, which an agent knows of,
   * and one that would mark the session with a team it hasn't seen: nobody asked for it, and a later draft for everyone
   * would be refused for it.
   */
  private similarPages(args: { title: string; description?: string; body: string }, acl: string, who: Identity, replaces: readonly Page[]): Similar {
    const repo = this.repo;
    const visible = visiblePages(repo, who);
    const map = folderIndex(visible.filter((p) => posix.dirname(p.path) === repo.config.knowledge_root)); // names every subject, and covers none
    const among = new Set(visible.filter((p) => p !== map && p.status !== "deprecated" && this.sameAudience(served(repo, p), acl, who)));
    const hits = this.agentIndex.similar({ title: args.title, description: args.description, body: args.body }, (i) => among.has(repo.pages[i]!));
    const least = Math.max(SIMILAR_LEAST, SIMILAR_NEAR * (hits[0]?.score ?? 0));
    const close = hits.filter((h) => h.score >= least).map((h) => repo.pages[h.index]!).filter((p) => !replaces.includes(p));
    const known = (p: Page) => [p.blob, served(repo, p).blob].some((blob) => blob !== undefined && blob === this.textGiven.get(p.id));
    const unseen = (p: Page) => [p.acl, ...this.titleTeams(served(repo, p), who)].some((a) => a !== ACL_INTERNAL && !this.tainted.has(a));
    return {
      listed: close.slice(0, SIMILAR_PAGES),
      named: close
        .filter((p) => !known(p) && !unseen(p))
        .slice(0, SIMILAR_PAGES)
        .map((p) => served(repo, p))
        .map((p) => ({ id: p.id, title: this.titleOf(p, who), owner_team: p.owner_team, status: p.status, citable: pageStatus(p, repo, this.now()).citable })),
    };
  }

  /** draft_page's `answer`, with what's asked of an agent whose page is long, and the pages it's close to. */
  private withNotes<T extends object>(answer: T, long: string | null, { named }: Similar, went: keyof typeof SIMILAR_NOTES): T & { similar?: SimilarPage[]; note?: string } {
    return { ...answer, ...(named.length ? { similar: named } : {}), ...noted("note" in answer && String(answer.note), long, named.length > 0 && SIMILAR_NOTES[went]) };
  }

  /**
   * Looks, for one reader at a time, for the canonical pages that still say a value that a change of `page` replaced, of the
   * same thing, surest first: those they can see, each by its text as someone on no team is shown it. So what they're told
   * comes of nothing that a page hides from anyone. Not a decision record, which says what was so on its day.
   *
   * `before` and `after`: the page's text where the change goes, a pull request's branch say. Both are read as they're
   * written: redacted, a text the caller wrote would tell them whether a page it names is there. So nothing is said of a page
   * that has, on the default branch (`main`), something in it that the reader isn't shown. The change is made by now, or
   * about to be, and never fails for this.
   */
  private elsewhere(page: Page, main: string, before: string, after: string): Elsewhere {
    let replaced: Replaced[] | undefined;
    const look = (who: Identity): StillSaid<Page>[] => {
      try {
        const [theirs, was, is] = [main, before, after].map((text) => splitFrontmatter(text, { quiet: true }).body) as [string, string, string];
        if (this.pageText(page, who, theirs) !== theirs) return [];
        replaced ??= replacedValues(was, is);
        if (!replaced.length) return [];
        const { repo, openBodies, openWords } = this.loaded;
        const pages = visiblePages(repo, who).filter((p) => p.status === "canonical" && p.type !== "adr");
        const among = [...new Set(pages.map((p) => p.acl))].map((acl) => {
          const words = openWords.get(acl) ?? new PageWords(new Map(pages.filter((p) => p.acl === acl).map((p) => [p, openBodies.get(p)!])));
          openWords.set(acl, words);
          return words;
        });
        return stillSaid(replaced, among, repo.byId.get(page.id));
      } catch (err) {
        process.stderr.write(`docsworth: propose_edit: couldn't look for pages that still say what the change replaced (${(err as Error)?.message})\n`);
        return [];
      }
    };
    // An agent whose session has seen no team's page is told what the pull request says: one look for both.
    const looks = new Map<string, StillSaid<Page>[]>();
    return (who) => {
      const key = audience(who);
      const told = looks.get(key) ?? look(who);
      looks.set(key, told);
      return told;
    };
  }

  /**
   * propose_edit's `answer`, with those pages. Nobody asked for them, so it names what someone on only the teams whose
   * pages this session has seen would be shown, which adds nothing to its taint, and counts the rest.
   */
  private withSaid<T extends { note?: string }>(answer: T, who: Identity, elsewhere: Elsewhere): T & { also_said_in?: SaidIn[]; also_said_in_others?: number; note?: string } {
    const seen: Identity = { ...who, teams: new Set([...who.teams].filter((t) => this.seen.has(t))) };
    const near = elsewhere(seen);
    const quiet = near.slice(0, SAID_SHOWN);
    const named = new Set(quiet.map((s) => s.page.id));
    // Both looks: one that had too much to read says nothing, and the other still stands.
    const all = new Set([...near, ...elsewhere(who)].map((s) => s.page.id));
    const others = [...all].filter((id) => !named.has(id)).length;
    if (!all.size) return answer;
    /** As a reader sees it; but as it's written where the value is in what's left out, such as a link's address. */
    const shown = ({ line, value }: StillSaid<Page>) => [plainText(line), line].find((text) => text.includes(value)) ?? line;
    return {
      ...answer,
      ...(quiet.length ? { also_said_in: quiet.map((s) => ({ id: s.page.id, title: this.titleOf(s.page, seen), citable: pageStatus(s.page, this.repo, this.now()).citable, snippet: snippet(shown(s), s.value) })) } : {}),
      ...(others ? { also_said_in_others: others } : {}),
      ...noted(answer.note, quiet.length > 0 && SAID_NOTES["applied" in answer ? "folder" : "github"], others > 0 && SAID_OTHERS_NOTE),
    };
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

  /** PR `n`, if it's an open draft PR of the caller's (`readDraftPr`) that only adds pages as `want` would be: the same owner and audience, verified alike. */
  private async ownDraftPr(lander: GitHubLander, n: number, who: Identity, want: { owner_team: string; acl: string; verified: boolean }): Promise<OwnDraftPr> {
    const notFound = () =>
      new ToolError("not_found", `no open Docsworth draft PR #${n} of yours adds ${want.verified ? "verified pages" : "drafts"} for @${this.repo.config.github.org}/${want.owner_team} to \`${want.acl}\`, as this one would be`);
    const pr = await this.readDraftPr(lander, n, who, notFound);
    if (!pr.pages.every((p) => p.owner_team === want.owner_team && p.acl === want.acl && p.status === (want.verified ? "canonical" : "draft"))) throw notFound();
    // The PR stays within check_pr's bound, or neither it nor another add could read it.
    if (pr.pages.length >= MAX_PR_FILES) throw new ToolError("invalid", `PR #${n} adds ${pr.pages.length} pages, and a Docsworth PR changes at most ${MAX_PR_FILES} files: open a new one`);
    return pr;
  }

  /**
   * PR `n`, if it's an open Docsworth draft PR of the caller's that only adds pages. Each file is read at the
   * head as the loader would load it: a `.md` under the knowledge root, where the checkout has no page, then
   * parsed from its blob. Every refusal is the caller's one `notFound`, as ownPr's are.
   */
  private async readDraftPr(lander: GitHubLander, n: number, who: Identity, notFound: () => ToolError): Promise<OwnDraftPr> {
    const { gh, repo: repoSlug, base } = lander;
    if (!Number.isInteger(n) || n < 1 || n > 1e9) throw new ToolError("invalid", "`pr_number` must be a whole number from 1 to 1000000000");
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
      const pages: OwnDraftPr["pages"] = [];
      for (const f of files) {
        const rel = f.filename.startsWith(`${root}/`) ? f.filename.slice(root.length + 1) : null;
        if (f.status !== "added" || !rel || !f.filename.endsWith(".md") || rel.split("/").some((seg) => seg === "" || seg === "." || seg === "..") || repo.byPath.has(f.filename)) throw notFound();
        if (!/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/.test(f.sha)) throw notFound();
        const page = parsePage(f.filename, await gh.getBlob(repoSlug, f.sha, MAX_PAGE_BYTES));
        if (!isPage(page)) throw notFound();
        pages.push(page);
      }
      return { number: n, url: pr.html_url, branch: pr.head.ref, head: pr.head.sha, pages };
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
    if (into.pages.some((p) => p.path === built.path || p.id === built.id)) return null;
    if ((await lander.tree.file(built.path, into.head)) || (await lander.tree.file(built.path, lander.base))) return null;
    return this.commitToDraftPr(lander, into, built, commitMessage);
  }

  /** One file of the caller's own draft PR `into`, new or changed: a commit on the head that was read, moved fast-forward only. */
  private async commitToDraftPr(lander: GitHubLander, into: OwnDraftPr, file: { id: string; path: string; content: string }, commitMessage: string): Promise<PrAnswer & { updated: true }> {
    this.beforeDraftAdd?.();
    try {
      await updatePr(lander.gh, {
        repo: lander.repo,
        baseBranch: lander.base,
        prNumber: into.number,
        branch: into.branch,
        head: into.head,
        pageId: file.id,
        kind: "draft",
        changes: [{ path: file.path, bytes: Buffer.from(file.content, "utf8") }],
        commitMessage: withCredit(commitMessage, lander.trailers(this.byAgent)),
      });
    } catch (err) {
      if (err instanceof PrUpdateError) throw new ToolError("unavailable", err.message);
      throw err;
    }
    return { pr_url: into.url, pr_number: into.number, branch: into.branch, updated: true };
  }

  /**
   * `version`: the page's version as the caller read it (`ui_page`). Local mode needs it. On GitHub
   * only the web app's is taken, over HTTP: `read` gives an agent none to send, so one it sent was
   * worked out from git, not read. Without one it's the text this session was last given when this
   * call was made: a `read` still running then wasn't checked before it.
   * Verify is refused unless the default branch's file is exactly that (`requireRead`): a record
   * shows nobody the text it vouches for, and a draft's PR shows only the status and date it
   * changes, so neither may make citable a text nobody read.
   */
  async verify(args: { id: string; version?: string }) {
    const read: TextRead = args.version === undefined || this.surface !== "http" ? { given: this.textGiven.get(args.id) } : { version: args.version };
    const { who, page, lander } = await this.writeContext("verify", args.id);
    if (!who.teams.has(page.owner_team.toLowerCase())) {
      // Local mode: the person's teams come from their own file, and the CLI's verify needs none.
      const file = lander.kind === "folder" ? (this.identity.localFile?.() ?? null) : null;
      const local = file ? `: add ${page.owner_team.toLowerCase()} to this folder's teams in ${file}, or verify it from a terminal in the folder: docsworth verify ${pathArg(page.path)}` : "";
      throw new ToolError("forbidden", `only members of @${this.repo.config.github.org}/${page.owner_team} can verify \`${page.id}\`${local}`);
    }
    // In local mode a person verifies, in the web app or with `docsworth verify`, never an agent.
    if (lander.kind === "folder") return this.surface === "http" ? this.verifyInFolder(who, lander, page, args.version) : this.askPerson(lander, page);
    // A canonical page is verified by a record, with no PR. Anything else keeps its PR: a draft
    // made citable is a change to what agents cite, and its owners review it.
    return page.status === "canonical" ? this.verifyByRecord(who, lander, page, read) : this.verifyByPr(who, lander, page, read);
  }

  /**
   * Refuse to verify `page` on GitHub unless `file`, the default branch's, is the text the caller
   * read. The refusal says what brings the two together: reading the page again where this server
   * has the new text already, else its checkout brought up to date first, which in team mode isn't
   * the person's to do. A session given no text of the page is refused too, never answered from the
   * checkout: a server that restarted has forgotten what it gave, and looks the same.
   */
  private requireRead(page: Page, base: string, file: { text: string; sha: string }, read: TextRead): void {
    const version = "version" in read ? read.version : read.given;
    if (isVersion(file, version)) return;
    if ("given" in read && isVersion(file, page.blob)) {
      // How an agent gets the text: `read` leaves out that of a page that isn't citable.
      const citable = pageStatus(page, this.repo, this.now()).citable;
      if (!citable && this.repo.config.policy.include_stale === "denied")
        throw new ToolError("unavailable", `verify covers only the text you read, and this knowledge base's policy (\`include_stale: denied\`) withholds \`${page.id}\`'s from agents while it isn't citable; ask someone on @${this.repo.config.github.org}/${page.owner_team} to read it and verify it in the web app`);
      const how = citable ? "" : " with `include_stale: true`";
      throw new ToolError(
        "unavailable",
        version
          ? `\`${page.id}\` changed since you read it; \`read\` it again${how}, and have the change checked before you verify it`
          : `verify covers only the text you read, and this session hasn't read \`${page.id}\`; \`read\` it${how}, have it checked, then verify`,
      );
    }
    if (isVersion(file, page.blob)) throw new ToolError("unavailable", `\`${page.id}\` changed since you opened it; reload it and read the change before verifying`);
    const then = this.team ? "ask whoever runs this server to update its checkout, then read the page again and verify" : "update the checkout (a change it has to the page must be merged first), read it again, then verify";
    throw new ToolError("unavailable", `\`${page.id}\` on ${base} isn't the text you read; ${then}`);
  }

  /**
   * An agent's verify in local mode: writes nothing, and answers with where the page's person can
   * read the change and verify it. A page their verify would refuse is refused here, the same way.
   */
  private async askPerson(lander: FolderLander, page: Page): Promise<{ id: string; path: string; verified: false; needs_person: true; url?: string; command: string; message: string; sources?: undefined }> {
    const file = await lander.tree.file(page.path, lander.base);
    if (!file || !samePage(file.text, page)) throw stalePage(page, lander);
    const out = verified(file.text, formatDate(utcToday(this.now())), []);
    if ("reason" in out) throw new ToolError("invalid", `can't verify \`${page.id}\`: ${out.reason}`);
    const root = resolve(this.root);
    const url = this.pageLink?.(page.id) ?? null;
    const how = url
      ? "Give the user `url`, which opens the page in the web app, where they read it and click Verify. If it doesn't open, `docsworth service status` says whether the login service runs."
      : `The user can run \`docsworth serve ${pathArg(root)}\`, open the page and click Verify.`;
    return {
      id: page.id,
      path: page.path,
      verified: false,
      needs_person: true,
      ...(url ? { url } : {}),
      command: `docsworth verify --dir ${pathArg(root)} ${pathArg(join(root, page.path))}`,
      message: `Not verified: here a person on ${page.owner_team} verifies a page, once they've read it. ${how} \`command\` verifies it from their terminal, without showing it: it's theirs to run, not yours. Until they verify it, don't say it's verified.`,
    };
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
    // Sources: the folder's own from its checkout, as they're shown; others as the CLI pins them: where a token reads them, else left, saying why.
    const plan: { pins: Pin[]; left: PinLeft[] } = { pins: [], left: [] };
    const planned = (more: typeof plan) => void (plan.pins.push(...more.pins), plan.left.push(...more.left));
    const local = page.sources?.length ? this.sourcesAs(who, page) : null;
    const isOwn = (s: Source) => local !== null && s.repo.toLowerCase() === local.opts.knowledgeRepo?.toLowerCase();
    const [own, others] = [true, false].map((is) => (page.sources ?? []).filter((s) => isOwn(s) === is)) as [Source[], Source[]];
    if (own.length) planned(await resolvePins(own, local!.gh, local!.opts));
    if (others.length) {
      const client = await sourcesClient(this.current().config, process.env, this.root);
      planned(
        "gh" in client
          ? await resolvePins(others, client.gh)
          : { pins: [], left: others.map((s) => ({ repo: s.repo, path: s.path, from: s.commit, reason: `not read: ${client.why}`, confirmed: false })) },
      );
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
    if (sources) this.taintSources(page, who, [...sources.repinned, ...sources.left]);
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
   * audience), canonical, and the text they read (`requireRead`), or the record would vouch for
   * text nobody read. The head may have moved since, for other files. This server counts the record
   * from its next answer on, and fetches the branch in the background so the clone, and the other
   * servers reading it, have it too.
   */
  private async verifyByRecord(who: Identity, lander: GitHubLander, page: Page, read: TextRead) {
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
    const file = await lander.tree.file(page.path, head);
    const there = file && parsePage(page.path, file.text);
    if (!there || !isPage(there) || there.id !== page.id || there.owner_team !== page.owner_team || there.acl !== page.acl || there.status !== "canonical") throw stalePage(page, lander);
    this.requireRead(page, base, file, read);
    // Pins come from the page as loaded, which the caller may see: resolved from the pins in
    // effect (a record's, if one moved them), stored from the commits the file names.
    const plan = page.sources?.length ? await resolvePins(page.sources, gh, this.sourceRules(page, who)) : { pins: [], left: [] };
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
          message: withCredit(`verify(${page.id}): ${today} by @${who.login}`, lander.trailers()),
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
    if (sources) this.taintSources(page, who, [...sources.repinned, ...sources.left]);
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
  private async verifyByPr(who: Identity, lander: GitHubLander, page: Page, read: TextRead) {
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
    // shown only once it's confirmed as one a page may name.
    const plan = page.sources?.length ? await resolvePins(page.sources, gh, this.sourceRules(page, who)) : { pins: [], left: [] };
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
        done.read = gitBlobSha(Buffer.from(current, "utf8"));
        // What verify writes in a folder and from the CLI: canonical, reviewed today, refused for a
        // deprecated page (before it's asked to be read, which wouldn't help). A draft's verify PR is
        // how its owners make it citable.
        const out = verified(current, today, plan.pins);
        if ("reason" in out) throw new ToolError("invalid", `can't verify \`${page.id}\`: ${out.reason}`);
        this.requireRead(page, base, { text: current, sha: done.read }, read);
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
    if (sources) this.taintSources(page, who, [...sources.repinned, ...sources.left]);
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
        files = await this.filesOf(gh, repoSlug, pr, "verify");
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
    if (who.mode !== "github" || !gh || !repoSlug) return { id: args.id, checked: false as const, why: NO_PULLS };
    let found: OurPull[];
    let more: boolean;
    // The page's verify PRs, by number: whether each would make citable text nobody read.
    const outdated = new Map<number, boolean>();
    try {
      const base = await this.baseBranch(gh, repoSlug);
      ({ found, more } = await this.openOurs(gh, repoSlug, base));
      for (const f of found)
        if (f.kind === "verify" && f.files?.some((file) => file.filename === asked.path)) outdated.set(f.pr.number, await this.verifyOutdated(gh, repoSlug, base, f.pr.head.sha, f.files));
    } catch (err) {
      return { id: args.id, checked: false as const, why: this.pullsRefused(err, repoSlug, "ui_page_prs") };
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

  /** The open PRs of Docsworth's shape into `base`, among the newest 100, each with its files; `more` when GitHub has others. */
  private async openOurs(gh: GitHubClient, repoSlug: string, base: string): Promise<{ found: OurPull[]; more: boolean }> {
    const { ours, more } = await this.listOurs(gh, repoSlug, base);
    return { found: await this.withFiles(gh, repoSlug, ours), more };
  }

  /** The same, listed alone: which are whose is known before any file is read. */
  private async listOurs(gh: GitHubClient, repoSlug: string, base: string): Promise<{ ours: Omit<OurPull, "files">[]; more: boolean }> {
    const listed = await gh.listOpenPulls(repoSlug, base, 100);
    const ours = listed.pulls.flatMap((pr) => {
      const kind = docsworthKind(pr, base);
      return kind ? [{ pr, kind }] : [];
    });
    return { ours, more: listed.more };
  }

  private withFiles(gh: GitHubClient, repoSlug: string, ours: readonly Omit<OurPull, "files">[]): Promise<OurPull[]> {
    return inEights(ours, async (o) => ({ ...o, files: await this.filesOf(gh, repoSlug, o.pr, o.kind) }));
  }

  /** Why the token may not list PRs, or read what one adds (`needs`: the permission), for a view to say; any other failure is thrown as GitHub's not answering. */
  private pullsRefused(err: unknown, repoSlug: string, tool: string, needs: "Pull requests" | "Contents" = "Pull requests"): string {
    if (err instanceof GitHubError && err.status === 403 && !err.rateLimited && !err.headers?.has("x-github-sso")) return `your token can't read ${needs.toLowerCase()} in ${repoSlug}: grant it ${needs}: read`;
    if (!(err instanceof GitHubError)) process.stderr.write(`docsworth: ${tool}: ${(err as Error)?.stack ?? String(err)}\n`);
    throw new ToolError("unavailable", "GitHub didn't answer while listing open pull requests; try again");
  }

  /**
   * The caller's changes that aren't in yet, for the app's overview. On GitHub, the open Docsworth
   * PRs they opened (`opener`: on a team server, by its ledger), each by the page it's about, its
   * kind, number, link and date: no PR title, branch or file, which are other people's text and
   * could name a page the caller can't see. A PR with no page the caller can see is neither listed
   * nor counted. Without `all`, only PRs every visible page of which is everyone's; `others` counts
   * the rest. Without GitHub to ask it says so (`checked: false`), as ui_page_prs does.
   *
   * In a folder a change waits as a draft: those the caller's own teams don't own, since
   * ui_overview lists the ones they do. A folder doesn't record whose a change is, so these are
   * whoever's; `waiting` says whether one is a change to a verified page or a page never verified.
   *
   * With `reviews`, for someone on a team, what waits for their review comes too, from the same listing:
   * the others' open PRs about a page a team of theirs owns, by every rule above, each with who opened it.
   * They're read after the caller's own and apart, so one that can't be takes nothing from the caller's:
   * `reviews` then says why. `reviews_all` and `reviews_limit` are its own `all` and `limit`. In a folder
   * it's nothing: the drafts waiting on their teams are that list.
   */
  async uiMyChanges(args: { all?: boolean; limit?: number; reviews?: boolean; reviews_all?: boolean; reviews_limit?: number } = {}) {
    const who = await this.identity.get();
    this.permit("ui_my_changes", who);
    const all = args.all === true;
    if (this.localMode()) {
      const first = <T>(xs: T[]) => xs.slice(0, args.limit ?? LIST_SHOWN);
      const { dates } = await this.changeDates();
      const repo = this.current();
      this.permit("ui_my_changes", who);
      const { shown, total, others } = this.draftsWhere(visiblePages(repo, who), dates, who, all, first, (p) => !who.teams.has(p.owner_team.toLowerCase()));
      const drafts = shown.map(({ page, row }) => ({ ...row, waiting: repo.verified?.has(page) ? ("change" as const) : ("new" as const) }));
      return { checked: true as const, folder: true as const, drafts, total, others };
    }
    const gh = this.identity.github;
    const repoSlug = this.current().config.github.repo;
    if (who.mode !== "github" || !gh || !repoSlug) return { checked: false as const, why: NO_PULLS };
    let reading: "Pull requests" | "Contents" = "Pull requests";
    let listed: Awaited<ReturnType<typeof this.listOurs>>;
    let mine: OurPull[];
    let added: Map<PullFile, Page>;
    try {
      listed = await this.listOurs(gh, repoSlug, await this.baseBranch(gh, repoSlug));
      mine = await this.withFiles(gh, repoSlug, listed.ours.filter(({ pr }) => this.opener(pr, who)));
      reading = "Contents";
      added = await this.pagesAdded(gh, repoSlug, mine.flatMap((f) => f.files ?? []));
    } catch (err) {
      return { checked: false as const, why: this.pullsRefused(err, repoSlug, "ui_my_changes", reading) };
    }
    // Someone on no team has none to review, and nothing more is read for them.
    const theirs = args.reviews === true && who.teams.size > 0 ? await this.toReview(gh, repoSlug, listed.ours.filter(({ pr }) => !this.isOwn(pr, who))) : null;
    // After the last await: the pages, and who may see them, as the repo is now.
    const repo = this.current();
    this.permit("ui_my_changes", who);
    const visible = new Map(visiblePages(repo, who).map((p) => [p.path, p]));
    /** The PRs of `found` about a page the caller can see, and one `keep` keeps, those first. */
    const about = (found: readonly OurPull[], added: ReadonlyMap<PullFile, Page>, keep: (p: Page) => boolean) =>
      found
        .map((f) => ({ ...f, pages: this.pagesOf(f.files ?? [], added, visible, repo, who) }))
        .filter((f) => f.pages.some(keep))
        .map((f) => ({ ...f, pages: [...f.pages.filter(keep), ...f.pages.filter((p) => !keep(p))] }));
    /** `rows` as they're given, each with what `also` says of it: by itself only those every page of which is everyone's. Taints with what's shown. */
    const given = <T extends object>(rows: ReturnType<typeof about>, all: boolean, limit = LIST_SHOWN, also: (pr: PullListed) => T) => {
      const listed = all ? rows : rows.filter((f) => f.pages.every((p) => this.sameAudience(p, ACL_INTERNAL, who)));
      const shown = listed.slice(0, limit);
      // The page named, and those only counted: how many a PR changes is told of them too.
      this.taintShown(shown.flatMap((f) => f.pages), who);
      const changes = shown.map(({ pr, kind, pages }) => {
        const page = pages[0]!;
        return {
          number: pr.number,
          url: /^https:\/\//.test(pr.html_url) ? pr.html_url : null,
          kind,
          opened: pr.created_at,
          draft: Boolean(pr.draft),
          // Its id only where it's on the default branch: a head can claim any id, a hidden page's included.
          page: { ...(visible.get(page.path) === page ? { id: page.id } : {}), title: this.titleOf(page, who) },
          more: pages.length - 1,
          ...also(pr),
        };
      });
      return { changes, total: listed.length, others: rows.length - listed.length };
    };
    const own = given(about(mine, added, () => true), all, args.limit, () => ({}));
    const reviews = !theirs
      ? null
      : "why" in theirs
        ? { checked: false as const, why: theirs.why }
        : { checked: true as const, ...given(about(theirs.found, theirs.added, (p) => who.teams.has(p.owner_team.toLowerCase())), args.reviews_all === true, args.reviews_limit, (pr) => ({ by: this.openedBy(pr) })) };
    return { checked: true as const, ...own, truncated: listed.more, ...(reviews ? { reviews } : {}) };
  }

  /** Others' open PRs with their files and the pages they add, or why they can't be read. */
  private async toReview(gh: GitHubClient, repoSlug: string, theirs: readonly Omit<OurPull, "files">[]): Promise<{ found: OurPull[]; added: Map<PullFile, Page> } | { why: string }> {
    let reading: "Pull requests" | "Contents" = "Pull requests";
    try {
      const found = await this.withFiles(gh, repoSlug, theirs);
      reading = "Contents";
      // A folder's move may change 100 files, and its pages are on the default branch: what else it adds isn't read.
      return { found, added: await this.pagesAdded(gh, repoSlug, found.flatMap((f) => (f.kind === "move" ? [] : (f.files ?? [])))) };
    } catch (err) {
      try {
        return { why: this.pullsRefused(err, repoSlug, "ui_my_changes", reading) };
      } catch (refused) {
        if (refused instanceof ToolError) return { why: refused.message };
        throw refused;
      }
    }
  }

  /**
   * Whether a PR is the caller's own, so not theirs to review: by `opener`, and on a team server one their own
   * GitHub account opened too. The server's account there may be a person's as well, and what it opened for
   * others isn't theirs.
   */
  private isOwn(pr: PullListed, who: Identity): boolean {
    const author = pr.user?.login.toLowerCase();
    return this.opener(pr, who) || (author !== undefined && author === who.login?.toLowerCase() && author !== this.team?.serverLogin.toLowerCase());
  }

  /** Who opened a PR: on a team server, whom its account opened it for. Null for an account that's gone. */
  private openedBy(pr: PullListed): string | null {
    const author = pr.user?.login ?? null;
    return this.team && author?.toLowerCase() === this.team.serverLogin.toLowerCase() ? (this.team.forOf(pr.number) ?? author) : author;
  }

  /** The pages among PRs' `files` that they add, each as its head has it: by blob, through the loader's own parser. One that can't be read, or is no page, is left out. */
  private async pagesAdded(gh: GitHubClient, repoSlug: string, files: readonly PullFile[]): Promise<Map<PullFile, Page>> {
    const root = this.current().config.knowledge_root;
    const added = files.filter((f) => f.status === "added" && f.filename.endsWith(".md") && f.filename.startsWith(`${root}/`) && /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/.test(f.sha));
    const pages = new Map<PullFile, Page>();
    await inEights(added, async (f) => {
      const key = `${repoSlug}@${f.sha}:${f.filename}`;
      let page = addedPages.get(key);
      if (page === undefined) {
        try {
          const text = await gh.getBlob(repoSlug, f.sha, MAX_PAGE_BYTES);
          const parsed = parsePage(f.filename, text);
          page = isPage(parsed) ? { ...parsed, body: "", headings: [], links: [] } : null;
          if (page && text.length - (parsed as Page).body.length > ADDED_FIELDS_MAX) return void pages.set(f, page);
        } catch (err) {
          if (err instanceof GitHubError && err.status === 404) return;
          if (!(err instanceof BlobTooLargeError)) throw err;
          page = null;
        }
        addedPages.set(key, page);
        if (addedPages.size > ADDED_KEPT) addedPages.delete(addedPages.keys().next().value!);
      }
      if (page) pages.set(f, page);
    });
    return pages;
  }

  /**
   * The pages a PR's `files` are about that `who` can see: those it adds, then those it moves, then
   * those it changes, then those whose attachments it changes. `added` holds its new files' pages as
   * its head has them. One is a new page only when nothing says it's a page the caller can't be told
   * about: its path is no page's (nor one's that didn't load), no page has its id, and every page the
   * PR takes away or changes, or whose attachment it does, is one they can see now. A page of a team
   * they left, moved (or copied, its original cut to a stub) and opened up by their own PR, is none,
   * nor is it once the original has left the default branch, where nothing says any longer whose it was.
   */
  private pagesOf(files: readonly PullFile[], added: ReadonlyMap<PullFile, Page>, visible: ReadonlyMap<string, Page>, repo: Repo, who: Identity): Page[] {
    const invalid = new Set(repo.invalid.map((p) => p.path));
    const taken = files.flatMap((f) => [...(f.status === "removed" ? [f.filename] : []), ...(f.previous_filename ? [f.previous_filename] : [])]);
    const touched = files.flatMap((f) => (f.status === "added" ? [] : [f.previous_filename ?? f.filename])).map((p) => attachmentOwner(p) ?? p);
    const unknowable = touched.some((p) => /\.md$/i.test(p) && !visible.has(p));
    const fresh = files.flatMap((f) => added.get(f) ?? []).filter((p) => !unknowable && !repo.byPath.has(p.path) && !invalid.has(p.path) && !repo.byId.has(p.id) && !repo.invalid.some((i) => i.id === p.id) && canSee(p, who));
    const at = (paths: readonly string[]) => paths.flatMap((p) => visible.get(p) ?? []);
    const beside = files
      .flatMap((f) => [f.filename, ...(f.previous_filename ? [f.previous_filename] : [])])
      .flatMap((p) => {
        const page = visible.get(attachmentOwner(p) ?? "");
        return page && this.besideVisible(p, who) ? [page] : [];
      });
    return [...new Set([...fresh, ...at(taken), ...at(files.map((f) => f.filename)), ...beside])];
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

  /** A PR's files against its base (one page of them), or null past its kind's bound; a PR gone since is none. */
  private async filesOf(gh: GitHubClient, repoSlug: string, pr: PullListed, kind: CheckPrResult["kind"]): Promise<readonly PullFile[] | null> {
    const key = `${repoSlug}#${pr.number}@${pr.head.sha}^${pr.base.sha}`;
    if (prFiles.has(key)) return prFiles.get(key)!;
    let files: readonly PullFile[] | null;
    try {
      files = await boundedFiles(gh, repoSlug, pr.number, kind);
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
    if (!(pr.changed_files >= 1 && pr.changed_files <= filesBound(kind))) throw notFound();
    // One page, not paginated: a push between the two calls can't grow it past the cap.
    const files = await boundedFiles(gh, repoSlug, n, kind);
    if (!files?.length) throw notFound();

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
    // Each is read once: a move's removed page is compared with every page added.
    const reads = new Map<string, Promise<Page>>();
    const readAt = async (path: string, sha: string) => {
      if (!/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/.test(sha)) throw notFound();
      const p = parsePage(path, await gh.getBlob(repoSlug, sha, MAX_PAGE_BYTES));
      if (!isPage(p) || !canSee(p, who)) throw notFound();
      return p;
    };
    const pageAt = (path: string, sha: string) => {
      const key = `${path}\0${sha}`;
      let page = reads.get(key);
      if (!page) reads.set(key, (page = readAt(path, sha)));
      return page;
    };
    /** A page renamed as it is, where that's the very text the checkout has for it: read already, so not again. */
    const unchanged = (f: PullFile) => (f.status === "renamed" ? [f.previous_filename, f.filename].flatMap((p) => visible.get(p ?? "") ?? []).find((p) => p.blob === f.sha) : undefined);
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
      if (f.status !== "added" && f.status !== "modified" && f.status !== "renamed" && f.status !== "removed") throw notFound();
      if (f.status === "renamed" && (!underRoot(f.previous_filename) || !isMd(f.previous_filename))) throw notFound();
    }
    // The texts it's told by, a few at a time: a folder's move has up to 50 pages, each on two sides.
    await inEights(pageFiles.filter((f) => !unchanged(f)), (f) => pageAt(f.filename, f.sha));
    for (const f of pageFiles) {
      if (f.status === "removed") continue;
      let from: string | null = f.status === "renamed" ? f.previous_filename! : null;
      const head = unchanged(f) ?? (await pageAt(f.filename, f.sha));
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

/** The PR body's lines for verify's sources: repos and paths as code spans, which render nothing but their text. Every pin had a commit: a page as it's loaded has no source without one. */
function sourceLines(s: VerifiedSources): string[] {
  return [
    ...s.repinned.map((p) => `- Moved the pin of ${codeSpan(p.path)} in ${codeSpan(p.repo)} from \`${p.from!.slice(0, 7)}\` to \`${p.to.slice(0, 7)}\`.${changeNote(p)}`),
    ...s.left.map((l) => ("repo" in l ? `- Left the pin of ${codeSpan(l.path)} in ${codeSpan(l.repo)}: ${l.reason}.` : `- Left a source's pin: ${l.reason}.`)),
  ];
}

/** What verify knew of a repinned file, for the PR's reviewer: once it merges, stale no longer reports the change. */
function changeNote({ change: c, folder }: { change?: PinChange; folder?: true }): string {
  const it = folder ? "folder" : "file";
  if (!c) return "";
  if (c.state === "unchanged") return ` The ${it} is unchanged.`;
  if (c.state === "unchecked") return ` Whether the ${it} changed couldn't be read: ${c.reason}.`;
  // GitHub's URL for the repository and two commit ids: an autolink, unless it holds what would end one.
  const link = /^https:\/\/[^\s<>]+$/.test(c.compare_url) ? `<${c.compare_url}>` : codeSpan(c.compare_url);
  return ` The ${it} changed in between: check the page against ${link}.`;
}
