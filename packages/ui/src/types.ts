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
  /** Files under the knowledge root that aren't valid pages: a count only, never their names. */
  skipped_files?: number;
  /** The most recently changed pages: internal ones unless asked for all (absent before 0.7). */
  recent?: (PageSummary & { changed: string })[];
  /** How many of the newest pages the internal filter left out. */
  recent_others?: number;
  /** Why there are no dates (not a git checkout). */
  recent_why?: string;
}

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

export interface Backlinks {
  pages: PageSummary[];
  /** Visible pages of another audience left out unless asked for all. */
  others: number;
}

export interface HistoryList {
  checked: boolean;
  commits: { sha: string; date: string; author: string }[];
  more: boolean;
  why?: string;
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

/** `undated`: a reference git couldn't date by its line, checked at the page's newest change alone (freshness's rule). */
export type GoneFiles = { checked: true; files: { path: string; removed: string | null; commit: string | null }[]; undated: boolean } | { checked: false; why: string };

export type SourceState =
  | { repo: string; path: string; commit: string; state: "unchanged" }
  | { repo: string; path: string; commit: string; state: "changed"; change: "modified" | "removed" | "not a file"; compare_url: string; file_url: string | null }
  | { repo?: string; path?: string; commit?: string; state: "unchecked"; reason: string };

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

export interface WriteResult {
  pr_url: string;
  pr_number: number;
  branch: string;
  /** propose_edit with `move_to`: where the page goes, and the pages whose links to it were rewritten. */
  moved?: { from: string; to: string };
  links_updated?: string[];
  /** propose_edit with `attachments`: the files committed beside the page. */
  attached?: string[];
  /** propose_edit with `pr_number`: the change went into that PR, as one more commit. */
  updated?: boolean;
}

export interface DraftResult extends WriteResult {
  id: string;
  path: string;
}
