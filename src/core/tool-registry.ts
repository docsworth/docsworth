import type { AuditEvent } from "./audit-log.js";
import { POLICY_TOOLS } from "./config.js";
import { ATTACHMENT_NAME, MAX_ATTACHMENTS } from "./attachments.js";
import { COMMENT_ACTIONS, isCommentId } from "./comments.js";
import { SEGMENT } from "./move.js";
import { MAX_FIELDS } from "./page-fields.js";
import { EDITABLE_FIELDS, MAX_SUPERSEDES, PAGE_TYPES, parseSourceFiles } from "./schema.js";

// Every MCP tool, once. The server registers from it, the policy and audit log read it:
// which tools write, which `policy.tools` entry each answers to, what the audit log may
// record of its arguments, and which page ids its response returned. A tool missing here
// is refused by the policy and recorded as unknown.

/** A name `policy.tools` in .knowledge/config.yaml can key on. */
export type PolicyName = (typeof POLICY_TOOLS)[number];

type Structured = Record<string, any>;
type Returned = Pick<AuditEvent, "returned" | "excluded" | "pr_url" | "applied_path" | "record_commit" | "comment" | "comment_commit" | "needs_person">;

export interface ToolSpec {
  readonly name: string;
  /** `all`: every server (stdio and HTTP). `http`: only `docsworth serve` sessions. */
  readonly surface: "all" | "http";
  /** Only in local mode (no `github.repo`): registered and listed there alone, so GitHub mode's tools are as they were. */
  readonly local?: true;
  /**
   * A guest may call it (`Identity.guest`). Before marking one: a guest has no clone and no GitHub, so its answer may
   * hold nothing of a file that isn't a page they can see, nor of a pull request, and nothing in it may depend on a page
   * they can't see (`test/guests-views.test.ts` compares the two, tool by tool).
   */
  readonly guest?: true;
  /** Has side effects: its intent is audited before it runs, and `policy.writes` turns it off. */
  readonly write: boolean;
  /** The `policy.tools` entry this tool answers to. */
  readonly policy: PolicyName;
  /** Arguments the audit log may record, each checked against FIELD_CHECKS. */
  readonly auditFields: readonly string[];
  /** An argument checked as another field is, where its name means something else here. */
  readonly auditAs?: Readonly<Record<string, string>>;
  /** Page ids and PR links in a successful response (the service already filtered it by ACL). */
  returned(sc: Structured): Returned;
}

/** How many ids one `ui_titles` takes: the most the web app keeps of one kind (packages/ui/src/personal.ts). */
export const MAX_TITLE_IDS = 100;
/** The most paths one `ui_link_check` takes: more links than a page anyone writes has new. */
export const MAX_LINK_PATHS = 200;

/** How far back each of `ui_search`'s `changed_within` reaches, as a review period is written (duration.ts). */
export const CHANGED_WITHIN = { week: "7d", month: "1m", quarter: "3m", year: "1y" } as const;
export type ChangedWithin = keyof typeof CHANGED_WITHIN;

const SLUGISH = /^[a-z0-9][a-z0-9_-]{0,63}$/;

/**
 * The shape each recordable argument must have to be recorded as given. A value that
 * fails its check is recorded as "<invalid>", so a malformed call can't smuggle text into
 * the log through, say, `path`.
 */
export const FIELD_CHECKS: Readonly<Record<string, (v: unknown) => boolean>> = {
  // A page id, or a mirrored page's (`mirror:<source>:<space>:<native id>`, v0.2 L2).
  id: (v) => typeof v === "string" && (/^[a-z0-9][a-z0-9-]{0,99}$/.test(v) || /^mirror:(?:confluence|notion):[A-Za-z0-9_.~-]{1,64}:[A-Za-z0-9_-]{1,64}$/.test(v)),
  type: (v) => typeof v === "string" && (PAGE_TYPES as readonly string[]).includes(v),
  owner_team: (v) => typeof v === "string" && SLUGISH.test(v),
  applies_to: (v) => typeof v === "string" && /^[a-z0-9][a-z0-9:_./-]{0,99}$/i.test(v),
  path: (v) => typeof v === "string" && /^[a-z0-9_./-]{0,200}$/i.test(v) && !v.includes(".."),
  include_stale: (v) => typeof v === "boolean",
  draft: (v) => typeof v === "boolean",
  verified: (v) => typeof v === "boolean",
  acl: (v) => typeof v === "string" && SLUGISH.test(v),
  polish: (v) => typeof v === "boolean",
  limit: (v) => typeof v === "number" && Number.isInteger(v) && v >= 0 && v <= 1000,
  offset: (v) => typeof v === "number" && Number.isInteger(v) && v >= 0 && v <= 1_000_000,
  max_nodes: (v) => typeof v === "number" && Number.isInteger(v) && v >= 1 && v <= 500,
  list_limit: (v) => typeof v === "number" && Number.isInteger(v) && v >= 1 && v <= 1000,
  snippets: (v) => v === "markdown" || v === "text",
  pr_number: (v) => typeof v === "number" && Number.isInteger(v) && v >= 1 && v <= 1e9,
  // The web app's views.
  around: (v) => FIELD_CHECKS.id!(v),
  current: (v) => FIELD_CHECKS.id!(v),
  // Recorded as how many (auditValue).
  ids: (v) => Array.isArray(v) && v.length <= MAX_TITLE_IDS && v.every((id) => FIELD_CHECKS.id!(id)),
  supersedes: (v) => Array.isArray(v) && v.length <= MAX_SUPERSEDES && v.every((id) => FIELD_CHECKS.id!(id)),
  changes: (v) => typeof v === "boolean",
  with_acl: (v) => typeof v === "string" && SLUGISH.test(v),
  // Not `path`, which is recorded as given wherever the call succeeds: a search in a folder that isn't
  // there does. Recorded only if a page is in it (audit-transport.ts, CLOSED).
  folder: (v) => FIELD_CHECKS.path!(v),
  changed_within: (v) => typeof v === "string" && Object.hasOwn(CHANGED_WITHIN, v),
  all: (v) => typeof v === "boolean",
  due_all: (v) => typeof v === "boolean",
  stale_all: (v) => typeof v === "boolean",
  recent_all: (v) => typeof v === "boolean",
  drafts_all: (v) => typeof v === "boolean",
  changed_all: (v) => typeof v === "boolean",
  comments_all: (v) => typeof v === "boolean",
  long_all: (v) => typeof v === "boolean",
  reviews: (v) => typeof v === "boolean",
  reviews_all: (v) => typeof v === "boolean",
  reviews_limit: (v) => FIELD_CHECKS.limit!(v),
  source: (v) => FIELD_CHECKS.limit!(v),
  // ui_comment's. Its text is never recorded, nor what the caller saw of the thread.
  action: (v) => (COMMENT_ACTIONS as readonly unknown[]).includes(v),
  comment: (v) => typeof v === "string" && isCommentId(v),
  undo: (v) => typeof v === "boolean",
  reply_to: (v) => typeof v === "string" && isCommentId(v),
  commit: (v) => typeof v === "string" && /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/.test(v),
  from: (v) => FIELD_CHECKS.commit!(v),
  at: (v) => FIELD_CHECKS.commit!(v),
  status: (v) => typeof v === "string" && ["canonical", "draft", "deprecated", "overdue", "due_soon"].includes(v),
  sort: (v) => typeof v === "string" && ["title", "changed", "due"].includes(v),
  // propose_edit's: an object of the page's fields, `sources`, `supersedes` and `fields`, recorded as their names (auditValue).
  frontmatter: (v) =>
    Boolean(v) && typeof v === "object" && !Array.isArray(v) && Object.keys(v as object).length > 0 && Object.keys(v as object).every((k) => k === "sources" || k === "supersedes" || k === "fields" || (EDITABLE_FIELDS as readonly string[]).includes(k)),
  // `list`'s and draft_page's: a collection's fields, recorded as the names of those the config declares (audit-transport.ts), never a value.
  fields: (v) => Boolean(v) && typeof v === "object" && !Array.isArray(v) && Object.keys(v as object).length <= MAX_FIELDS,
  // draft_page's: recorded as how many (auditValue), never which: the page may be for one team.
  sources: (v) => "files" in parseSourceFiles(v, "sources"),
  // propose_edit's: a path under the knowledge root, by checkDestination's own segment rule (no
  // segment starting with a dot, so no `..`; `notes..v2.md` is one).
  move_to: (v) => typeof v === "string" && v.length <= 200 && v.split("/").every((seg) => SEGMENT.test(seg)),
  // ui_move_folder's, by the same rule. Its `from` is recorded as `folder` is.
  to: (v) => FIELD_CHECKS.move_to!(v),
  // propose_edit's: recorded as the files' names (auditValue), never their bytes.
  attachments: (v) =>
    Array.isArray(v) && v.length >= 1 && v.length <= MAX_ATTACHMENTS && v.every((a) => Boolean(a) && typeof a === "object" && typeof a.name === "string" && ATTACHMENT_NAME.test(a.name)),
  // ui_attachment's: a destination as the page writes it, printable and without spaces.
  src: (v) => typeof v === "string" && v.length >= 1 && v.length <= 300 && /^[\x21-\x7e]+$/.test(v),
};

/**
 * What the audit log records of an argument that passed its check: a value as it is, but an
 * object by its keys alone (`frontmatter`'s values are page text a caller typed), and a list of
 * page ids, or of files a page describes, by how many: the ids the caller was shown are the event's `returned`.
 */
export function auditValue(v: unknown): string | number | boolean {
  // Attachments: the files' names (their check has passed), not their bytes.
  if (Array.isArray(v)) return v.length && v.every((a) => typeof (a as { name?: unknown } | null)?.name === "string") ? v.map((a: { name: string }) => a.name).join(",") : v.length;
  return v && typeof v === "object" ? Object.keys(v).sort().join(",") : (v as string | number | boolean);
}

/** The pages a change's two sides, or one version, name in their `supersedes` (ui_history's, and ui_page's waiting change). */
const sidesNamed = (change: Structured | undefined): string[] => [
  ...new Set([change?.before, change?.after, change?.version].flatMap((side: Structured | undefined) => (Array.isArray(side?.fields?.supersedes) ? side.fields.supersedes.map(String) : []))),
];
const ids = (xs: unknown) => (Array.isArray(xs) ? xs.map((x: Structured) => String(x?.id)) : []);
/** Where a write landed: the PR it opened, or, in local mode, the file it changed in the folder. */
const landed = (sc: Structured): Returned =>
  typeof sc.pr_url === "string" ? { pr_url: sc.pr_url } : sc.applied === true && typeof sc.path === "string" ? { applied_path: sc.path } : {};
/** The same for a change to a page, with the pages its answer names. */
const edited = (sc: Structured): Returned => {
  const returned = [...new Set([...(Array.isArray(sc.links_updated) ? sc.links_updated.map(String) : []), ...ids(sc.also_said_in)])];
  return { ...landed(sc), ...(returned.length ? { returned } : {}) };
};
/** A verify of a canonical page writes a record, not a PR: the commit it made on the records branch. */
const recordCommit = (sc: Structured): Returned => {
  const commit = (sc.recorded as Structured | undefined)?.commit;
  return typeof commit === "string" && /^[0-9a-f]{40}([0-9a-f]{24})?$/.test(commit) ? { record_commit: commit } : {};
};

/** A comment written: which, and on GitHub the commit it landed in. */
const commented = (sc: Structured): Returned => ({
  ...(typeof sc.comment === "string" && isCommentId(sc.comment) ? { comment: sc.comment } : {}),
  ...(FIELD_CHECKS.commit!(sc.commit) ? { comment_commit: sc.commit } : {}),
});

export const TOOLS: readonly ToolSpec[] = [
  {
    name: "search",
    surface: "all",
    write: false,
    policy: "search",
    auditFields: ["type", "owner_team", "applies_to", "include_stale", "limit", "snippets"],
    // Mirrored pages were shown too (as context), so they count as returned.
    returned: (sc) => ({ returned: [...ids(sc.results), ...ids(sc.mirrored)], excluded: ids(sc.excluded) }),
  },
  // A page whose text `read` left out was shown by owner and reason only: excluded, as in search.
  {
    name: "read",
    surface: "all",
    write: false,
    policy: "read",
    auditFields: ["id", "include_stale"],
    returned: (sc) => (typeof sc.content === "string" ? { returned: [String(sc.id)] } : { excluded: [String(sc.id)] }),
  },
  {
    name: "list",
    surface: "all",
    write: false,
    policy: "list",
    auditFields: ["path", "type", "fields"],
    returned: (sc) => ({ returned: [...(sc.index ? [String(sc.index.id)] : []), ...ids(sc.pages)] }),
  },
  { name: "stale", surface: "all", write: false, policy: "stale", auditFields: ["owner_team"], returned: (sc) => ({ returned: ids(sc.pages) }) },
  // A move names the pages whose links it updated: the caller can see each (linkingPages). A change to the text, those that
  // still say a value it replaced (`also_said_in`).
  {
    name: "propose_edit",
    surface: "all",
    write: true,
    policy: "propose_edit",
    auditFields: ["id", "draft", "polish", "frontmatter", "move_to", "pr_number", "attachments"],
    returned: edited,
  },
  { name: "verify", surface: "all", write: true, policy: "verify", auditFields: ["id"], returned: (sc) => (sc.needs_person === true ? { needs_person: true } : { ...landed(sc), ...recordCommit(sc) }) },
  // The new page's id is the server's (random), so the intent can't name it: it is
  // recorded from the successful response only.
  {
    name: "draft_page",
    surface: "all",
    write: true,
    policy: "draft_page",
    auditFields: ["type", "owner_team", "acl", "draft", "verified", "pr_number", "supersedes", "sources", "fields"],
    // The pages close to it were shown too (`similar`).
    returned: (sc) => ({ ...(typeof sc.id === "string" ? { returned: [sc.id, ...ids(sc.similar)] } : {}), ...landed(sc) }),
  },
  // The one comment an agent writes: a report of a problem with a page. It answers to `comment`, as the web
  // app's do. Its text is never recorded.
  {
    name: "report_problem",
    surface: "all",
    write: true,
    policy: "comment",
    auditFields: ["id"],
    returned: (sc) => commented(sc),
  },
  // Reads a PR back, so it answers to `read`. Only pages whose id came from the default
  // branch are recorded: a head can claim any id, a hidden page's included. No pr_url,
  // which in the log means a write opened that PR.
  {
    name: "check_pr",
    surface: "all",
    write: false,
    policy: "read",
    auditFields: ["pr_number"],
    returned: (sc) => ({ returned: Array.isArray(sc.pages) ? sc.pages.filter((p: Structured) => p?.on_default === true).map((p: Structured) => String(p.id)) : [] }),
  },
  // The web app's views, on `docsworth serve` sessions only. They show page lists, so they
  // answer to `list`: a policy that refuses `list` refuses them too.
  { name: "ui_capabilities", surface: "http", guest: true, write: false, policy: "list", auditFields: ["with_acl"], returned: () => ({}) },
  { name: "ui_overview", surface: "http", guest: true, write: false, policy: "list", auditFields: ["list_limit", "due_all", "stale_all", "recent_all", "drafts_all", "comments_all", "changed_all", "long_all"], returned: (sc) => ({ returned: [...ids(sc.due_soon), ...ids(sc.stale), ...ids(sc.recent), ...ids(sc.drafts), ...ids(sc.open_comments), ...ids(sc.long)] }) },
  { name: "ui_graph", surface: "http", guest: true, write: false, policy: "list", auditFields: ["owner_team", "max_nodes", "around"], returned: (sc) => ({ returned: ids(sc.nodes) }) },
  // The sidebar's folders, the index of pages, and a page's backlinks: page lists.
  { name: "ui_tree", surface: "http", guest: true, write: false, policy: "list", auditFields: ["path", "with_acl", "current"], returned: (sc) => ({ returned: [...(sc.index ? [String(sc.index.id)] : []), ...ids(sc.pages)] }) },
  { name: "ui_pages", surface: "http", guest: true, write: false, policy: "list", auditFields: ["type", "owner_team", "applies_to", "status", "path", "sort", "limit"], returned: (sc) => ({ returned: ids(sc.pages) }) },
  // A folder's page: a page list, its descriptions left out for anyone the policy refuses `read`.
  { name: "ui_folder", surface: "http", guest: true, write: false, policy: "list", auditFields: ["path", "all", "limit"], returned: (sc) => ({ returned: [...(sc.index ? [String(sc.index.id)] : []), ...ids(sc.pages)] }) },
  // Open tasks, by page: their text is the pages', so they answer to `read`.
  { name: "ui_tasks", surface: "http", write: false, policy: "read", auditFields: ["all", "limit"], returned: (sc) => ({ returned: ids(sc.pages) }) },
  // The links that lead to no page the caller can see, on their teams' pages: page text again.
  { name: "ui_dead_links", surface: "http", write: false, policy: "read", auditFields: ["all", "limit"], returned: (sc) => ({ returned: ids(sc.pages) }) },
  // What the index's and search's filters offer: labels and folders, which name no page.
  { name: "ui_filters", surface: "http", guest: true, write: false, policy: "list", auditFields: ["all"], returned: () => ({}) },
  // The pages this browser kept (recent, starred, watched), and the tree's filter: titles by id.
  { name: "ui_titles", surface: "http", guest: true, write: false, policy: "list", auditFields: ["ids", "with_acl", "current", "changes"], returned: (sc) => ({ returned: ids(sc.pages) }) },
  { name: "ui_backlinks", surface: "http", guest: true, write: false, policy: "list", auditFields: ["id", "all"], returned: (sc) => ({ returned: ids(sc.pages) }) },
  { name: "ui_related", surface: "http", guest: true, write: false, policy: "list", auditFields: ["id", "all"], returned: (sc) => ({ returned: ids(sc.pages) }) },
  // What a page's own text points at, so it answers to `read`, as ui_page's `links` do.
  { name: "ui_links_out", surface: "http", guest: true, write: false, policy: "read", auditFields: ["id", "all"], returned: (sc) => ({ returned: ids(sc.pages) }) },
  // A page's history, the files it names that are gone or changed since it was verified, and its sources: each is the page's
  // own, so they answer to `read`, and the page is the `id` the event records. A change's sides
  // name the pages their `supersedes` lists; the pages their text links to are text, as in `read`.
  {
    name: "ui_history",
    surface: "http",
    guest: true,
    write: false,
    policy: "read",
    auditFields: ["id", "commit", "from", "at", "limit"],
    returned: (sc) => {
      const named = sidesNamed(sc);
      return named.length ? { returned: named } : {};
    },
  },
  // When the page changed, was created, and by whom: its history's own dates and names.
  { name: "ui_byline", surface: "http", guest: true, write: false, policy: "read", auditFields: ["id"], returned: () => ({}) },
  { name: "ui_gone", surface: "http", write: false, policy: "read", auditFields: ["id"], returned: () => ({}) },
  { name: "ui_since_verified", surface: "http", write: false, policy: "read", auditFields: ["id"], returned: () => ({}) },
  { name: "ui_sources", surface: "http", write: false, policy: "read", auditFields: ["id"], returned: () => ({}) },
  // The pages of the caller's teams whose files changed, over all of them: how many, and no file.
  { name: "ui_source_changes", surface: "http", write: false, policy: "read", auditFields: ["all", "limit"], returned: (sc) => ({ returned: ids(sc.pages) }) },
  // Which of them, by its place in that list: the file's lines, and its repository, are never recorded.
  { name: "ui_source_change", surface: "http", write: false, policy: "read", auditFields: ["id", "source"], returned: () => ({}) },
  // People's search for the app: prefix, typo and phrase matching the agents' `search` never does.
  // It answers to `search`, so a policy that refuses `search` refuses it. Its query is never
  // recorded, `include_queries` or not: typed as someone types, it holds half-words and pastes.
  {
    name: "ui_search",
    surface: "http",
    guest: true,
    write: false,
    policy: "search",
    auditFields: ["type", "owner_team", "applies_to", "folder", "changed_within", "include_stale", "limit", "offset"],
    returned: (sc) => ({ returned: ids(sc.results), excluded: ids(sc.excluded) }),
  },
  // A page for the app: `read`'s view plus the ids of the visible pages it links to, and the pages that replace it; where a change
  // waits on it (local mode), its verified version's and the file's sides name pages as a history's do.
  {
    name: "ui_page",
    surface: "http",
    guest: true,
    write: false,
    policy: "read",
    auditFields: ["id", "all"],
    returned: (sc) => {
      const named = [...ids(sc.replaced_by?.pages), ...sidesNamed(sc.verified?.change)];
      return { returned: [...new Set([String(sc.id), ...Object.values((sc.links ?? {}) as Record<string, string>), ...named])] };
    },
  },
  // The web editor's `[[`: pages it may link to from page `id`, by title. Only what's returned taints.
  { name: "ui_link_targets", surface: "http", write: false, policy: "list", auditFields: ["id"], returned: (sc) => ({ returned: ids(sc.pages) }) },
  // Which paths someone typing a link names no page they can see by. It names none back, and never records what was typed.
  { name: "ui_link_check", surface: "http", write: false, policy: "list", auditFields: ["with_acl"], returned: () => ({}) },
  // The team's own page templates, which name no page a reader on no team can't see. They aren't pages.
  { name: "ui_templates", surface: "http", write: false, policy: "list", auditFields: [], returned: (sc) => ({ returned: [...new Set(((sc.templates ?? []) as { links: Record<string, string> }[]).flatMap((t) => Object.values(t.links)))] }) },
  // A copy of a page, as it's sent: the text it's given, its links written for the copy's folder. It shows no
  // page, and answers to `draft_page`: whoever may send a page may have its links written.
  { name: "ui_copy_links", surface: "http", write: false, policy: "draft_page", auditFields: ["path", "type"], returned: () => ({}) },
  // The open Docsworth PRs that change page `id`: reads PRs back, so it answers to `read`, as check_pr does.
  { name: "ui_page_prs", surface: "http", write: false, policy: "read", auditFields: ["id"], returned: (sc) => ({ returned: typeof sc.id === "string" ? [sc.id] : [] }) },
  // The caller's own open PRs, or in a folder the drafts waiting on other teams; and those waiting for
  // their review. A page only its PR has carries no id: a head can claim any, a hidden page's included.
  {
    name: "ui_my_changes",
    surface: "http",
    write: false,
    policy: "read",
    auditFields: ["all", "limit", "reviews", "reviews_all", "reviews_limit"],
    returned: (sc) => {
      const about = (changes: unknown) => (Array.isArray(changes) ? changes.flatMap((c: Structured) => (typeof c?.page?.id === "string" ? [c.page.id] : [])) : []);
      return { returned: [...about(sc.changes), ...ids(sc.drafts), ...about((sc.reviews as Structured | undefined)?.changes)] };
    },
  },
  // propose_edit with an old version's text, so it answers to that tool's policy.
  { name: "ui_restore", surface: "http", write: true, policy: "propose_edit", auditFields: ["id", "at"], returned: edited },
  // Every page of a folder the caller can see, moved: propose_edit's `move_to` for each, so it answers to
  // that tool's policy. Without `seen` it writes nothing, and says which pages it would move.
  {
    name: "ui_move_folder",
    surface: "http",
    write: true,
    policy: "propose_edit",
    auditFields: ["from", "to", "all"],
    auditAs: { from: "folder" },
    returned: (sc) => (sc.preview === true ? { returned: [...new Set([...ids(sc.pages), ...ids(sc.linking)])] } : landed(sc)),
  },
  // A page's comments: as much the page's as its text, so they answer to `read`. The pages their text
  // links to are recorded as ui_page's are.
  { name: "ui_comments", surface: "http", guest: true, write: false, policy: "read", auditFields: ["id", "all"], returned: (sc) => ({ returned: [...new Set(Object.values((sc.links ?? {}) as Record<string, string>))] }) },
  // Which comments, over every page, are for the caller. Not even their pages are recorded: for someone on no team, a
  // page there says that a comment on it names them. Each is one they can see, and is recorded once they open it.
  { name: "ui_for_you", surface: "http", guest: true, write: false, policy: "read", auditFields: ["all"], returned: () => ({}) },
  // It and `report_problem` have a policy name of their own: nobody reviews a comment.
  {
    name: "ui_comment",
    surface: "http",
    guest: true,
    write: true,
    policy: "comment",
    auditFields: ["id", "action", "comment", "reply_to"],
    returned: (sc) => ({ ...landed(sc), ...commented(sc) }),
  },
  // Who followed a page, and it worked: no words, and no change to a page. It answers to `comment`, as it's kept beside them.
  { name: "ui_followed", surface: "http", write: true, policy: "comment", auditFields: ["id", "undo"], returned: (sc) => ({ ...landed(sc), ...commented(sc) }) },
  // Local mode, a person's: a page's waiting change discarded, its verified copy made the page
  // again. It decides what agents cite, as verify does, so it answers to `verify`.
  { name: "ui_discard", surface: "http", local: true, write: true, policy: "verify", auditFields: ["id"], returned: (sc) => landed(sc) },
  // An image or PDF a page links to: as much the page's as its text, so it answers to `read`.
  { name: "ui_attachment", surface: "http", guest: true, write: false, policy: "read", auditFields: ["id", "src", "pr_number"], returned: (sc) => ({ returned: [String(sc.id)] }) },
  // A page as the caller's own open PR has it, for the editor: ui_page's view of that version.
  {
    name: "ui_pr_page",
    surface: "http",
    write: false,
    policy: "read",
    auditFields: ["id", "pr_number"],
    returned: (sc) => ({ returned: [String(sc.id), ...Object.values((sc.links ?? {}) as Record<string, string>)] }),
  },
];

// A Map, not an object: a tool called `constructor` or `__proto__` must not look known.
const BY_NAME = new Map(TOOLS.map((t) => [t.name, t]));

/** The tool called `name`, or undefined for any name that isn't one. */
export function toolSpec(name: string): ToolSpec | undefined {
  return BY_NAME.get(name);
}

/** Names of the tools with side effects. */
export const WRITE_TOOLS: ReadonlySet<string> = new Set(TOOLS.filter((t) => t.write).map((t) => t.name));
