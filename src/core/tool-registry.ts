import type { AuditEvent } from "./audit-log.js";
import { POLICY_TOOLS } from "./config.js";
import { ATTACHMENT_NAME, MAX_ATTACHMENTS } from "./attachments.js";
import { SEGMENT } from "./move.js";
import { EDITABLE_FIELDS, PAGE_TYPES } from "./schema.js";

// Every MCP tool, once. The server registers from it, the policy and audit log read it:
// which tools write, which `policy.tools` entry each answers to, what the audit log may
// record of its arguments, and which page ids its response returned. A tool missing here
// is refused by the policy and recorded as unknown.

/** A name `policy.tools` in .knowledge/config.yaml can key on. */
export type PolicyName = (typeof POLICY_TOOLS)[number];

type Structured = Record<string, any>;
type Returned = Pick<AuditEvent, "returned" | "excluded" | "pr_url" | "applied_path" | "record_commit">;

export interface ToolSpec {
  readonly name: string;
  /** `all`: every server (stdio and HTTP). `http`: only `docsworth serve` sessions. */
  readonly surface: "all" | "http";
  /** Only in local mode (no `github.repo`): registered and listed there alone, so GitHub mode's tools are as they were. */
  readonly local?: true;
  /** Has side effects: its intent is audited before it runs, and `policy.writes` turns it off. */
  readonly write: boolean;
  /** The `policy.tools` entry this tool answers to. */
  readonly policy: PolicyName;
  /** Arguments the audit log may record, each checked against FIELD_CHECKS. */
  readonly auditFields: readonly string[];
  /** Page ids and PR links in a successful response (the service already filtered it by ACL). */
  returned(sc: Structured): Returned;
}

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
  with_acl: (v) => typeof v === "string" && SLUGISH.test(v),
  all: (v) => typeof v === "boolean",
  recent_all: (v) => typeof v === "boolean",
  drafts_all: (v) => typeof v === "boolean",
  commit: (v) => typeof v === "string" && /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/.test(v),
  status: (v) => typeof v === "string" && ["canonical", "draft", "deprecated", "overdue", "due_soon"].includes(v),
  sort: (v) => typeof v === "string" && ["title", "changed", "due"].includes(v),
  // propose_edit's: an object of the five fields, recorded as their names (auditValue).
  frontmatter: (v) =>
    Boolean(v) && typeof v === "object" && !Array.isArray(v) && Object.keys(v as object).length > 0 && Object.keys(v as object).every((k) => (EDITABLE_FIELDS as readonly string[]).includes(k)),
  // propose_edit's: a path under the knowledge root, by checkDestination's own segment rule (no
  // segment starting with a dot, so no `..`; `notes..v2.md` is one).
  move_to: (v) => typeof v === "string" && v.length <= 200 && v.split("/").every((seg) => SEGMENT.test(seg)),
  // propose_edit's: recorded as the files' names (auditValue), never their bytes.
  attachments: (v) =>
    Array.isArray(v) && v.length >= 1 && v.length <= MAX_ATTACHMENTS && v.every((a) => Boolean(a) && typeof a === "object" && typeof a.name === "string" && ATTACHMENT_NAME.test(a.name)),
  // ui_attachment's: a destination as the page writes it, printable and without spaces.
  src: (v) => typeof v === "string" && v.length >= 1 && v.length <= 300 && /^[\x21-\x7e]+$/.test(v),
};

/**
 * What the audit log records of an argument that passed its check: a value as it is, but an
 * object by its keys alone. `frontmatter`'s values are page text a caller typed.
 */
export function auditValue(v: unknown): string | number | boolean {
  // Attachments: the files' names (their check has passed), not their bytes.
  if (Array.isArray(v)) return v.map((a: { name: string }) => a.name).join(",");
  return v && typeof v === "object" ? Object.keys(v).sort().join(",") : (v as string | number | boolean);
}

/** The pages a change's two sides name in their `supersedes` (ui_history's, and ui_page's waiting change). */
const sidesNamed = (change: Structured | undefined): string[] => [
  ...new Set([change?.before, change?.after].flatMap((side: Structured | undefined) => (Array.isArray(side?.fields?.supersedes) ? side.fields.supersedes.map(String) : []))),
];
const ids = (xs: unknown) => (Array.isArray(xs) ? xs.map((x: Structured) => String(x?.id)) : []);
/** Where a write landed: the PR it opened, or, in local mode, the file it changed in the folder. */
const landed = (sc: Structured): Returned =>
  typeof sc.pr_url === "string" ? { pr_url: sc.pr_url } : sc.applied === true && typeof sc.path === "string" ? { applied_path: sc.path } : {};
/** A verify of a canonical page writes a record, not a PR: the commit it made on the records branch. */
const recordCommit = (sc: Structured): Returned => {
  const commit = (sc.recorded as Structured | undefined)?.commit;
  return typeof commit === "string" && /^[0-9a-f]{40}([0-9a-f]{24})?$/.test(commit) ? { record_commit: commit } : {};
};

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
    auditFields: ["path", "type"],
    returned: (sc) => ({ returned: [...(sc.index ? [String(sc.index.id)] : []), ...ids(sc.pages)] }),
  },
  { name: "stale", surface: "all", write: false, policy: "stale", auditFields: ["owner_team"], returned: (sc) => ({ returned: ids(sc.pages) }) },
  // A move names the pages whose links it updated: the caller can see each (linkingPages).
  {
    name: "propose_edit",
    surface: "all",
    write: true,
    policy: "propose_edit",
    auditFields: ["id", "draft", "polish", "frontmatter", "move_to", "pr_number", "attachments"],
    returned: (sc) => ({ ...landed(sc), ...(Array.isArray(sc.links_updated) && sc.links_updated.length ? { returned: sc.links_updated.map(String) } : {}) }),
  },
  { name: "verify", surface: "all", write: true, policy: "verify", auditFields: ["id"], returned: (sc) => ({ ...landed(sc), ...recordCommit(sc) }) },
  // The new page's id is the server's (random), so the intent can't name it: it is
  // recorded from the successful response only.
  {
    name: "draft_page",
    surface: "all",
    write: true,
    policy: "draft_page",
    auditFields: ["type", "owner_team", "acl", "draft", "verified", "pr_number"],
    returned: (sc) => ({ ...(typeof sc.id === "string" ? { returned: [sc.id] } : {}), ...landed(sc) }),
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
  { name: "ui_capabilities", surface: "http", write: false, policy: "list", auditFields: [], returned: () => ({}) },
  { name: "ui_overview", surface: "http", write: false, policy: "list", auditFields: ["list_limit", "recent_all", "drafts_all"], returned: (sc) => ({ returned: [...ids(sc.due_soon), ...ids(sc.stale), ...ids(sc.recent), ...ids(sc.drafts)] }) },
  { name: "ui_graph", surface: "http", write: false, policy: "list", auditFields: ["owner_team", "max_nodes", "around"], returned: (sc) => ({ returned: ids(sc.nodes) }) },
  // The sidebar's folders, the index of pages, and a page's backlinks: page lists.
  { name: "ui_tree", surface: "http", write: false, policy: "list", auditFields: ["path", "with_acl", "current"], returned: (sc) => ({ returned: [...(sc.index ? [String(sc.index.id)] : []), ...ids(sc.pages)] }) },
  { name: "ui_pages", surface: "http", write: false, policy: "list", auditFields: ["type", "owner_team", "status", "path", "sort", "limit"], returned: (sc) => ({ returned: ids(sc.pages) }) },
  { name: "ui_backlinks", surface: "http", write: false, policy: "list", auditFields: ["id", "all"], returned: (sc) => ({ returned: ids(sc.pages) }) },
  // A page's history, the files it names that are gone, and its sources: each is the page's
  // own, so they answer to `read`, and the page is the `id` the event records. A change's sides
  // name the pages their `supersedes` lists; the pages their text links to are text, as in `read`.
  {
    name: "ui_history",
    surface: "http",
    write: false,
    policy: "read",
    auditFields: ["id", "commit", "limit"],
    returned: (sc) => {
      const named = sidesNamed(sc);
      return named.length ? { returned: named } : {};
    },
  },
  { name: "ui_gone", surface: "http", write: false, policy: "read", auditFields: ["id"], returned: () => ({}) },
  { name: "ui_sources", surface: "http", write: false, policy: "read", auditFields: ["id"], returned: () => ({}) },
  // People's search for the app: prefix, typo and phrase matching the agents' `search` never does.
  // It answers to `search`, so a policy that refuses `search` refuses it. Its query is never
  // recorded, `include_queries` or not: typed as someone types, it holds half-words and pastes.
  {
    name: "ui_search",
    surface: "http",
    write: false,
    policy: "search",
    auditFields: ["type", "owner_team", "include_stale", "limit", "offset"],
    returned: (sc) => ({ returned: ids(sc.results), excluded: ids(sc.excluded) }),
  },
  // A page for the app: `read`'s view plus the ids of the visible pages it links to; where a change
  // waits on it (local mode), its verified version's and the file's sides name pages as a history's do.
  {
    name: "ui_page",
    surface: "http",
    write: false,
    policy: "read",
    auditFields: ["id"],
    returned: (sc) => {
      const shown = [String(sc.id), ...Object.values((sc.links ?? {}) as Record<string, string>)];
      return { returned: [...shown, ...sidesNamed(sc.verified?.change).filter((id) => !shown.includes(id))] };
    },
  },
  // The web editor's `[[`: pages it may link to from page `id`, by title. Only what's returned taints.
  { name: "ui_link_targets", surface: "http", write: false, policy: "list", auditFields: ["id"], returned: (sc) => ({ returned: ids(sc.pages) }) },
  // The open Docsworth PRs that change page `id`: reads PRs back, so it answers to `read`, as check_pr does.
  { name: "ui_page_prs", surface: "http", write: false, policy: "read", auditFields: ["id"], returned: (sc) => ({ returned: typeof sc.id === "string" ? [sc.id] : [] }) },
  // Local mode, a person's: a page's waiting change discarded, its verified copy made the page
  // again. It decides what agents cite, as verify does, so it answers to `verify`.
  { name: "ui_discard", surface: "http", local: true, write: true, policy: "verify", auditFields: ["id"], returned: (sc) => landed(sc) },
  // An image or PDF a page links to: as much the page's as its text, so it answers to `read`.
  { name: "ui_attachment", surface: "http", write: false, policy: "read", auditFields: ["id", "src", "pr_number"], returned: (sc) => ({ returned: [String(sc.id)] }) },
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
