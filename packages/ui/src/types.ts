// What Docsworth's tools return, as the UI reads it (src/core/service.ts is the source).

export type SlaState = "fresh" | "due_soon" | "overdue" | "unverified";
export type PageType = "runbook" | "adr" | "service" | "guide" | "policy";
export type PageStatus = "canonical" | "draft" | "deprecated";

export interface PageSummary {
  id: string;
  title: string;
  path: string;
  type: PageType;
  status: PageStatus;
  owner_team: string;
  last_verified: string;
  due: string | null;
  sla_state: SlaState;
  citable: boolean;
  /** Citable, and its text changed since `last_verified`: its owners clear it by verifying it (absent before 0.9). */
  changed_since_verified?: true;
}

export interface SearchResult extends PageSummary {
  snippet: string;
  score: number;
}

export interface Excluded {
  id: string;
  title: string;
  owner_team: string;
  reason: string;
}

export interface SearchResponse {
  results: SearchResult[];
  excluded: Excluded[];
  note?: string;
  /** "text" when the server cut snippets from the page as a reader sees it (search's `snippets: "text"`). */
  snippets?: "text";
}

/** A range of a text to mark, `[start, end)` in UTF-16 units (`ui_search`); checked before use (usableMarks). */
export type MarkRange = [number, number];

/** A result of people's search (`ui_search`). */
export interface UiSearchResult extends PageSummary {
  snippet: string;
  marks: { title: MarkRange[]; snippet: MarkRange[] };
  /** The text of every heading from the page's start through the one it matched under (headingIdFor). */
  heading?: string[];
  /** The headings it sits under, from its h2 down, to name it by. */
  section?: string[];
  /** Why agents won't cite it, when it came back with include_stale. */
  gate?: string;
}

export interface UiSearchResponse {
  results: UiSearchResult[];
  excluded: (Excluded & { marks?: { title: MarkRange[] } })[];
  /** How many rows the offsets page through. */
  total: number;
  next_offset?: number;
  /** The policy keeps gated pages out of search (`include_stale: denied`). */
  stale_denied?: boolean;
  /**
   * Where nothing matched, how many pages would: with drafts and pages past review let in, without the filters, or, where
   * neither gives any, with both. Each only if there are some. Absent from a server before 0.10.
   */
  left_out?: { stale?: number; filters?: number; both?: number };
}

export interface ReadResponse extends PageSummary {
  review_every: string;
  acl: string;
  supersedes: string[];
  applies_to: string[];
  flags: string[];
  gate_reason?: string;
  content: string;
}

/** `ui_page`'s answer for a repo page: `read`'s view, plus the description, which `read` doesn't return. */
export interface UiReadResponse extends ReadResponse {
  /** Set when the title (redacted as the body is, in every answer) shows other than it's written. */
  title_redacted?: true;
  /** Redacted as the body is: a link to a page the reader can't see shows as the placeholder. */
  description: string | null;
  /** Set when that redaction changed it (a hidden reference definition leaves no placeholder). */
  description_redacted?: true;
  /** How many files its `sources` names, and whether that field is malformed (absent before 0.7). */
  source_count?: number;
  sources_problem?: boolean;
  /** Which version of the page's file this is (`ui_page`): verify sends it back, and refuses another. */
  version?: string;
  /** Local mode: a change waits on the page, and agents are answered from its verified version till it's verified or discarded. */
  verified?: WaitingChange;
  /** The caller could verify it: on its team, with writes on, and it isn't retired (`ui_page`). The server asks GitHub again as they do. */
  can_verify?: true;
  /** The teams whose pages this session has seen, for which the server would refuse a change to this page (`ui_page`); absent for none. */
  blocked_by?: string[];
}

/**
 * The change waiting on a page in local mode (`ui_page`'s `verified`): the version agents are
 * answered from (`before`) and the file (`after`), shown as a history's change shows its sides.
 * `version` is the verified version's, which Discard sends back with the page's.
 */
export interface WaitingChange {
  last_verified: string;
  version: string;
  /** Whether agents cite the verified version now, and why not (past its review date, say). */
  citable: boolean;
  gate_reason?: string;
  change: { before: HistorySide; after: HistorySide };
  /** A source's pin moved: the sides give their sources as a count, which can stay the same. */
  sources_changed: boolean;
}

/**
 * A page as the caller's own open PR has it (ui_pr_page): its text and fields there, shown as
 * ui_page shows them, for the editor to change that version. Owner and audience are the page's.
 */
export interface UiPrPage extends Pick<UiReadResponse, "id" | "path" | "type" | "status" | "review_every" | "content" | "title" | "description" | "title_redacted" | "description_redacted"> {
  links: Record<string, string>;
  pr: { number: number; url: string };
}

/** What propose_edit's `frontmatter` takes: the page's own fields; `description: null` removes it. */
export interface FieldChanges {
  title?: string;
  type?: PageType;
  status?: PageStatus;
  review_every?: string;
  description?: string | null;
}

/** A mirrored wiki page (mirror.serve): context only, never citable, never edited here. */
export interface MirrorReadResponse {
  id: string;
  title: string;
  source: "confluence" | "notion";
  space: string;
  source_url: string;
  owner_team: string | null;
  last_edited: string | null;
  acl: string;
  citable: false;
  flags: string[];
  gate_reason: string;
  content: string;
}

/** What `ui_page` returns (and `read`, with a page's text): a repo page or a mirrored one. */
export type AnyPage = ReadResponse | MirrorReadResponse;
export const isMirror = (p: AnyPage): p is MirrorReadResponse => "source" in p;

export interface StaleEntry {
  id: string;
  title: string;
  path: string;
  owner_team: string;
  status: PageStatus;
  due: string | null;
  reason: string;
  detail: string;
}

export interface Tally {
  pages: number;
  citable: number;
  overdue: number;
  due_soon: number;
}

export interface Overview {
  as_of: string;
  totals: Tally & { draft: number; deprecated: number };
  teams: (Tally & { team: string })[];
  due_soon: PageSummary[];
  stale: StaleEntry[];
  /** How many there are when the lists were limited (list_limit). */
  due_soon_total?: number;
  stale_total?: number;
  /** The pages due soon that `due_soon` leaves out, and those past their review date or unowned that `stale` does: ones for, or naming, a team's pages (absent before 0.10, which listed them). */
  due_soon_others?: number;
  stale_others?: number;
  /** The pages that changed since they were verified that `stale` leaves out: ones for, or naming, a team's pages (absent before 0.9). */
  changed_others?: number;
  /** Files under the knowledge root that aren't valid pages: a count only, never their names. */
  skipped_files?: number;
  /** The most recently changed pages: internal ones unless asked for all (absent before 0.7). */
  recent?: (PageSummary & { changed: string })[];
  /** How many of the newest pages the internal filter left out. */
  recent_others?: number;
  /** Why there are no dates (not a git checkout). */
  recent_why?: string;
  /** The drafts the caller's teams own, which wait on their verify: internal ones unless asked for all (absent before 0.8). */
  drafts?: (PageSummary & { changed?: string })[];
  /** How many there are when the list was limited (list_limit). */
  drafts_total?: number;
  /** How many the internal filter left out. */
  drafts_others?: number;
  /** The pages with an open comment thread, the latest first: internal ones unless asked for all (absent before 0.9). */
  open_comments?: (PageSummary & { open: number; last: { by: string; at: string } })[];
  /** How many there are when the list was limited (list_limit). */
  open_comments_total?: number;
  /** How many open threads the internal filter left out. */
  open_comments_others?: number;
  /** Some pages' comments couldn't be read, so the list may be missing some. */
  open_comments_short?: true;
  /** With it: the server is fetching them now, so asking again soon may show more. */
  open_comments_checking?: true;
}

/** A comment on a page (`ui_comments`). */
export interface PageComment {
  id: string;
  by: string;
  at: string;
  edited?: string;
  /** Null where it names a page the caller can't see. */
  text: string | null;
  /** Taken back; it had replies. */
  deleted?: true;
  mine: boolean;
  /** What this browser keeps once it has shown the comment (personal.ts): another where it was written again and names the caller. */
  mark: string;
  can_edit: boolean;
  can_delete: boolean;
}

export interface CommentThread extends PageComment {
  /** The thread as the caller saw it, which every change to it sends back. */
  seen: string;
  open: boolean;
  resolved?: { by: string; at: string };
  /** The words of the page it's on, as the caller's own view of the page has them; or that they aren't on it, and the commit that left the page as it was. */
  on?: { words: string; before: string; after: string } | { gone: true; at?: string };
  replies: PageComment[];
}

/** What `ui_comments` returns: a page's comments, those of its audience or everyone's unless asked for all. */
export interface PageComments {
  id: string;
  /** The page's path, which a comment's links are relative to. */
  path: string;
  threads: CommentThread[];
  /** How many more the caller may see, which are a team's or name a team's pages. */
  others: number;
  /** The visible pages the comments link to: id by repo path. */
  links: Record<string, string>;
  /** Why none could be read. */
  unread?: string;
  /** On GitHub: whether the server is fetching the comments branch now, when it last could, and whether the last try failed. */
  checking?: boolean;
  fetched_at?: string | null;
  failed?: boolean;
}

/** Why a comment is for someone (core's for-you.ts). */
export interface ForYouItem {
  /** The comment's id. */
  id: string;
  mark: string;
  why: "named" | "replied" | "team";
  by: string;
  at: string;
  resolved?: true;
}

/** What `ui_for_you` returns: the comments that are for the caller, by page, the newest first; `others`, the marks of those it wasn't asked for. */
export interface ForYou {
  pages: (PageSummary & { items: ForYouItem[] })[];
  others: string[];
  /** Some pages' comments couldn't be read. */
  short?: true;
  /** The server is fetching the comments branch: asking again soon may give more. */
  checking?: true;
}

/** What `ui_comment` returns: where the change landed. */
export type CommentWrite = { id: string; action: string; comment: string } & ({ commit: string } | { applied: true; path: string });

/** One folder of the visible tree (`ui_tree`). */
export interface TreeFolder {
  path: string;
  index: PageSummary | null;
  pages: PageSummary[];
  /** Subfolders holding a visible page, by their path under the knowledge root. */
  dirs: string[];
  /** Visible pages, and folders holding only such pages, that `with_acl` left out. */
  others: number;
}

/** A folder's page (`ui_folder`): its index page, its subfolders by path, and its other pages by title. */
export interface FolderPage {
  path: string;
  index: PageSummary | null;
  pages: (PageSummary & { description?: string })[];
  /** How many pages there are when `limit` cut the list. */
  total: number;
  dirs: string[];
  /** Visible pages and folders left out without `all`: ones for, or naming, another team's pages. */
  others: number;
}

/** The visible pages with an unticked task (`ui_tasks`), the last changed first. */
export interface OpenTaskList {
  pages: (PageSummary & {
    changed?: string;
    /** How many the page has; `tasks` holds the first few. */
    open: number;
    /** Each by its text, and the heading it's under, by place in `headings`. */
    tasks: { text: string; heading?: number }[];
    /** The text of every heading from the page's start through the last one named (headingIdFor). */
    headings: string[];
  })[];
  total: number;
  others: number;
  /** Pages not looked through yet: asking again goes on with them. */
  unread: number;
}

/** The pages the person's teams own whose text, as they're shown it, reads `[restricted page]` (`ui_dead_links`), the last changed first. */
export interface DeadLinkList {
  pages: (PageSummary & {
    changed?: string;
    /** How many the page has; `places` holds the first few. */
    links: number;
    /** Each by the words around it, and the heading it's under, by place in `headings`. */
    places: { text: string; heading?: number }[];
    headings: string[];
  })[];
  total: number;
  others: number;
  unread: number;
}

/** An open pull request, by the page it's about. */
export interface OpenChange {
  number: number;
  url: string | null;
  kind: "propose" | "verify" | "draft" | "move";
  opened: string;
  draft: boolean;
  /** The page it's about: no id while only the PR has it. */
  page: { id?: string; title: string };
  /** How many more pages it changes. */
  more: number;
}

/** The caller's changes that aren't in yet (`ui_my_changes`): their open PRs, or in a folder the drafts waiting on other teams. */
export type MyChanges =
  | {
      checked: true;
      changes: OpenChange[];
      total: number;
      others: number;
      /** GitHub had more open PRs than were looked at. */
      truncated: boolean;
      /** Asked for with `reviews`, for someone on a team: others' open PRs on pages their teams own, each with who opened it (null for an account that's gone). */
      reviews?: { checked: true; changes: (OpenChange & { by: string | null })[]; total: number; others: number } | { checked: false; why: string };
    }
  | { checked: true; folder: true; drafts: (PageSummary & { changed?: string; waiting: "change" | "new" })[]; total: number; others: number }
  | { checked: false; why: string };

/** A page by its title and where it is (`ui_titles`); with `changes`, when git last changed it, and its version, as `ui_page` gives it. */
export interface TitledPage {
  id: string;
  title: string;
  path: string;
  changed?: string | null;
  version?: string;
}

export interface Titles {
  pages: TitledPage[];
  /** Visible pages `with_acl` left out. A page asked for by id that the reader can't see isn't counted. */
  others: number;
}

/** A page in the index, with the date git last changed it. */
export interface PageRow extends PageSummary {
  changed: string | null;
}

export interface PagesIndex {
  pages: PageRow[];
  total: number;
  teams: { team: string; pages: number }[];
  changed_why?: string;
}

/** What the filters offer (ui_filters): labels (`applies_to`) with how many pages carry each, and folders. */
export interface PageFilters {
  labels: { label: string; pages: number }[];
  /** By path under the knowledge root, each with its parents. */
  folders: string[];
  /** How many more of each only another audience's pages have, left out unless asked for all. */
  others: { labels: number; folders: number };
  /** Why the pages have no change dates. */
  changed_why?: string;
}

export interface Backlinks {
  pages: PageSummary[];
  /** Visible pages of another audience left out unless asked for all. */
  others: number;
}

/** A page another links to. `description`: as its reader may see it; left out where it names another audience's page, unless asked for all. */
export type LinkedPage = PageSummary & { description?: string };

/** What a page's text points at (ui_links_out): pages, its attachments, and other sites by host. */
export interface LinksOut {
  pages: LinkedPage[];
  /** `src`: the destination as the page writes it, which `ui_attachment` takes. */
  attachments: { name: string; src: string; size: number }[];
  /** The page names more files than were looked for. */
  attachments_cut?: true;
  web: { host: string; links: number }[];
  /** Pages and attachments of another audience left out unless asked for all. */
  others: number;
}

/** The pages related to one (ui_related), each with why: the labels both carry, and how many links they have in common. */
export interface RelatedPages {
  pages: (PageSummary & { labels: string[]; links: number })[];
  /** How many of the first few another audience's pages would add, left out unless asked for all. */
  others: number;
}

/**
 * What a page's history says of it (ui_byline). `created` is null where the history doesn't reach
 * the commit that made the page; `more_people` says others may have changed it, before what's listed;
 * `uncommitted`, that the file isn't the newest commit's.
 */
export type PageByline =
  | { checked: true; changed: { date: string; by: string[] } | null; created: string | null; people: string[]; more_people: boolean; uncommitted: boolean }
  | { checked: false; why: string };

/** A commit as a page's history lists it. `merged`: its author merged the change, and may not have written it. */
export interface HistoryEntry {
  sha: string;
  date: string;
  /** Empty in team mode where a commit of the server's account says nobody it was for. */
  author: string;
  merged?: true;
}

export interface HistoryList {
  checked: boolean;
  commits: HistoryEntry[];
  more: boolean;
  why?: string;
  /** The page's attachments a folder's hidden history doesn't keep (over the size limit), by name. */
  left_out?: string[];
  /** Why the folder's hidden history is as of an earlier snapshot (a write that didn't finish, say). */
  note?: string;
}

export interface HistoryFields {
  type: PageType;
  status: PageStatus;
  owner_team: string;
  acl: string;
  review_every: string;
  last_verified: string;
  applies_to: string[];
  description: string | null;
  supersedes: string[];
  sources: number;
}

/** One side of a change: not there, not shown (one value whatever the reason), or as its reader may see it. */
export type HistorySide = { absent: true } | { withheld: true } | { title: string; body: string; fields: HistoryFields };

export interface HistoryChange {
  checked: true;
  before: HistorySide;
  after: HistorySide;
}

/** Any two versions of a page, compared (ui_history's `from` and `commit`), and where the page is. */
export type HistoryCompared = HistoryChange & { path: string; acl: string };

/** A page as commit `at` left it: `links` where its links lead now, `attachments` how many files it names (none of them is shown). */
export interface HistoryVersion {
  checked: true;
  commit: HistoryEntry;
  version: HistorySide;
  links: Record<string, string>;
  attachments: number;
  /** Its links to pages and attachments that lead nowhere now, or to another page than then. */
  broken: string[];
  /** It links more files than were looked for, so `broken` may miss some. */
  broken_cut?: true;
  /** The reader isn't shown all of it, so can't restore it. */
  redacted?: true;
  /** Today's page says the same: a restore would change nothing. */
  same?: true;
  /** Today's page has changes no commit holds, which a restore replaces for good. */
  uncommitted?: true;
  /** The page's version now, which a restore names. */
  now?: string;
  path: string;
  acl: string;
}

/** `undated`: a reference git couldn't date by its line, checked at the page's newest change alone (freshness's rule). */
export type GoneFiles = { checked: true; files: { path: string; removed: string | null; commit: string | null }[]; undated: boolean } | { checked: false; why: string };

export type SourceState =
  | { repo: string; path: string; commit: string; state: "unchanged" }
  | { repo: string; path: string; commit: string; state: "changed"; change: "modified" | "removed" | "not a file"; compare_url: string; file_url: string | null }
  | { repo?: string; path?: string; commit?: string; state: "unchecked"; reason: string };

/** One of them, by its place in the list: where the file was modified, its text at the pin and now, or why it isn't shown. */
export type SourceChange = SourceState & { before?: string; after?: string; why?: string };

export type PageSources = { checked: true; problem: boolean; sources: SourceState[] } | { checked: false; count: number; problem: boolean; why: string };

/** Open Docsworth PRs that change a page: the editor's `ui_page_prs`, its type only (the edit chunk stays unloaded). */
export type { PagePr, PagePrs } from "./components/edit.js";

export interface GraphNode extends PageSummary {
  has_restricted_links: boolean;
}

export interface Graph {
  nodes: GraphNode[];
  edges: { from: string; to: string }[];
  /** How many visible pages the nodes were chosen from: more than `nodes` when limited. */
  total?: number;
  /** Each team's visible page count (names no page). */
  teams?: { team: string; pages: number }[];
}

export interface Capabilities {
  mode: "local" | "github";
  login: string | null;
  /** On a team server, the person's GitHub account id, which stays theirs when their login changes. */
  person?: number;
  org: string;
  repo: string | null;
  /** Where the pages are in the repository (absent before 0.7). */
  knowledge_root?: string;
  writes: boolean;
  write_tools: string[];
  writes_off?: string;
  /** Teams the app may offer as a new page's owner (names only). */
  teams: string[];
  /** The panels Docsworth pro supplies to the overview: none yet. */
  pro: string[];
  /** Docsworth pro's commands when pro is installed beside the server and loads; empty otherwise. Absent from a server before 0.3.2. */
  pro_commands?: string[];
}

/** A write's answer: a pull request opened (GitHub), or the folder changed (local mode). */
export type WriteResult = PrResult | AppliedResult;

export interface PrResult {
  pr_url: string;
  pr_number: number;
  branch: string;
  applied?: undefined;
  /** propose_edit with `move_to`: where the page goes, and the pages whose links to it were rewritten. */
  moved?: { from: string; to: string };
  links_updated?: string[];
  /** propose_edit with `attachments`: the files committed beside the page. */
  attached?: string[];
  /** propose_edit with `pr_number`: the change went into that PR, as one more commit. */
  updated?: boolean;
}

/** A write in local mode: the folder changed, at once. */
export interface AppliedResult {
  applied: true;
  id: string;
  path: string;
  /** The page's status after the write: a canonical page a change touched is a draft. */
  status: string | null;
  /** The folder's history's commit after the write, when it keeps one. */
  history: string | null;
  moved?: { from: string; to: string };
  links_updated?: string[];
  attached?: string[];
  pr_url?: undefined;
  pr_number?: undefined;
  branch?: undefined;
  updated?: undefined;
}

/** What moving a folder would do (`ui_move_folder`), paths under the knowledge root: internal pages by name, and the rest counted, unless asked with `all`. */
export interface MovePreview {
  preview: true;
  /** What was sent to be moved isn't what would move now: nothing was written. */
  changed?: true;
  from: string;
  to: string;
  ready: boolean;
  /** The tab has read a team's page that not every reader of these may see, so it can't move them. */
  reload: boolean;
  /** What was shown, for the move to be held to. */
  seen: string;
  pages: { id: string; title: string; path: string; to: string }[];
  others: number;
  attachments: number;
  linking: { id: string; title: string }[];
  linking_others: number;
  files: number;
  teams: string[];
  problems: string[];
  problems_others: number;
  /** The pages CODEOWNERS gives another team there, and the lines that keep them with their own. */
  owners: { file: string | null; pages: number; others: number; lines: string[] } | null;
  /** What a move doesn't update: links as HTML or whole URLs, and templates that link to these pages or start pages in the folder. */
  left: { links: number; templates: { linking: string[]; starting: string[] } };
  /** The open Docsworth PRs on these pages; null in local mode. */
  prs: null | { checked: false; why: string } | { checked: true; list: { number: number; url: string | null; kind: "propose" | "verify" | "draft" | "move"; yours: boolean }[]; others: number; truncated: boolean };
}

/** A folder moved: a pull request (GitHub), or the files (local mode). */
export type MovedFolder = { moved: { pages: number; attachments: number; linking: number }; to: string } & (
  | { pr_url: string; pr_number: number; branch: string; applied?: undefined }
  | { applied: true; history: string | null; pr_url?: undefined; pr_number?: undefined }
);

/** A source pin verify moved, and how the file compares with where it was pinned. */
export interface MovedPin {
  repo: string;
  path: string;
  from: string;
  to: string;
  change?: { state: "changed"; compare_url: string } | { state: "unchanged" } | { state: "unchecked"; reason: string };
}

/** What verify did with a page's `sources`: the pins it moved, and the ones it left, with why. */
export interface VerifiedSources {
  repinned: MovedPin[];
  left: ({ repo: string; path: string; reason: string } | { reason: string })[];
}

/** verify on a canonical page: a record on the records branch, with no PR. */
export interface RecordResult {
  id: string;
  last_verified: string;
  recorded: { branch: string; commit: string; url: string };
  sources?: VerifiedSources;
}

/** What verify answers: a record for a canonical page, a PR for a draft; in local mode, the folder changed. */
export type VerifyResult = RecordResult | WriteResult;

/** Discard (local mode): the page is its verified version again, canonical, as last verified then. */
export type DiscardResult = AppliedResult & { last_verified: string };

/** One of the repository's own page templates (`ui_templates`). */
export interface PageTemplate {
  name: string;
  title: string;
  type: Exclude<PageType, "adr">;
  dir?: string;
  /** Where its links are written from. */
  path: string;
  body: string;
  /** The path and id of each page it links to. */
  links: Record<string, string>;
}

export type DraftResult = WriteResult & {
  id: string;
  path: string;
};
