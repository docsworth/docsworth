import { z } from "zod";
import { DURATION_RE, parseDate } from "./duration.js";
import { amongPages, CODE_NAMES_NO_FILE, isAt, MAX_SOURCES, outsidePages, sameSource, SOURCE_REPO_RE, type SourceFile, type SourceFileGiven, truthProblem, validPath } from "./source-rules.js";

// The frontmatter contract from docs/format-spec.md (format: 1).

export const PAGE_TYPES = ["runbook", "adr", "service", "guide", "policy"] as const;
export const STATUSES = ["canonical", "draft", "deprecated"] as const;
export const REQUIRED_FIELDS = [
  "title",
  "id",
  "type",
  "status",
  "owner_team",
  "last_verified",
  "review_every",
] as const;
export const OPTIONAL_FIELDS = ["supersedes", "applies_to", "acl", "description", "sources", "source_of_truth", "fields"] as const;
/** The fields `propose_edit`'s `frontmatter` sets: the page's own, none that names another page or decides who sees it. */
export const EDITABLE_FIELDS = ["title", "type", "status", "review_every", "description", "source_of_truth"] as const;

/** Default ACL: anyone with read access to the knowledge repo. */
export const ACL_INTERNAL = "internal";

/** A team slug, or `internal` (owner_team, acl). */
export const SLUG_RE = /^[a-z0-9][a-z0-9_-]*$/;
/** A page id: lowercase letters, digits and dashes. */
export const ID_RE = /^[a-z0-9][a-z0-9-]*$/;
/** How many pages one write lists as replaced (`supersedes`), or takes off the list. */
export const MAX_SUPERSEDES = 20;

export const FrontmatterSchema = z.object({
  title: z.string().trim().min(1),
  id: z.string().regex(ID_RE, "lowercase letters, digits and dashes"),
  type: z.enum(PAGE_TYPES),
  status: z.enum(STATUSES),
  // A bare team slug; the org comes from config (github.org). Never `@user`.
  owner_team: z.string().regex(SLUG_RE, "a team slug like `platform` (no @, no org)"),
  last_verified: z
    .string()
    .refine((s) => parseDate(s) !== null, "a real calendar date as YYYY-MM-DD"),
  review_every: z.string().regex(DURATION_RE, "a period like 30d, 12w, 6m or 1y"),
  supersedes: z.array(z.string().regex(ID_RE)).optional(),
  applies_to: z.array(z.string().min(1)).optional(),
  acl: z.string().regex(SLUG_RE, "`internal` or a team slug").default(ACL_INTERNAL),
  description: z.string().optional(),
});

export type Frontmatter = z.infer<typeof FrontmatterSchema>;
export type PageType = (typeof PAGE_TYPES)[number];
export type PageStatus = (typeof STATUSES)[number];

export interface FieldIssue {
  field: string;
  message: string;
}

/** Validate raw frontmatter, returning issues keyed by field for the linter. */
export function validateFrontmatter(
  data: Record<string, unknown>,
): { ok: true; value: Frontmatter; unknownFields: string[] } | { ok: false; issues: FieldIssue[] } {
  const result = FrontmatterSchema.safeParse(data);
  const known = new Set<string>([...REQUIRED_FIELDS, ...OPTIONAL_FIELDS]);
  const unknownFields = Object.keys(data).filter((k) => !known.has(k));
  if (result.success) return { ok: true, value: result.data, unknownFields };

  const issues = result.error.issues.map((issue) => {
    const field = String(issue.path[0] ?? "(root)");
    const missing = data[field] === undefined;
    return { field, message: missing ? `missing required field \`${field}\`` : `\`${field}\`: ${issue.message}` };
  });
  return { ok: false, issues };
}

/** A file or a folder a page describes, and the commit it's named by: the one the page was last verified against, or stood at that day. */
export interface Source extends SourceFile {
  /** The full commit id. */
  commit: string;
}

/** One as `docsworth verify` takes it: with no commit yet, where verify is to give it its first. */
export type ToPin = SourceFile & Partial<Source>;

export { amongPages, CODE_NAMES_NO_FILE, isAt, MAX_SOURCES, outsidePages, sameSource, SOURCE_REPO_RE, type SourceFile, type SourceFileGiven, truthProblem, validPath };
export const COMMIT_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

/**
 * A page's `sources` field (docs/format-spec.md, "Sources"), or the first problem with it. Kept
 * out of FrontmatterSchema: sources never decide what is served or cited, so a malformed field
 * is a lint error on a page that still loads.
 */
export function parseSources(raw: unknown): { sources: Source[] } | { problem: string } {
  const r = fileList(raw, "sources", ["repo", "path", "commit"]);
  return "problem" in r ? r : { sources: r.files as Source[] };
}

/** `sources` as `docsworth verify` reads it: `parseSources`' rules, but an entry may have no commit yet. */
export function sourcesToPin(raw: unknown): { sources: ToPin[] } | { problem: string } {
  const r = fileList(raw, "sources", ["repo", "path", "commit"], undefined, true);
  return "problem" in r ? r : { sources: r.files };
}

/**
 * `raw` as the files a caller names, in the argument called `name`: `sources`' own rules, with no commit. One given
 * without its repository is in `own`, the knowledge repository. A local folder has none: its callers refuse every file.
 * A folder they name can end in a `/`, as people write one; in a page it has none.
 */
export function parseSourceFiles(raw: unknown, name: string, own = ""): { files: SourceFile[] } | { problem: string } {
  return fileList(raw, name, ["repo", "path"], own);
}

function fileList(raw: unknown, name: string, keys: readonly ("repo" | "path" | "commit")[], own?: string, unpinned = false): { files: ToPin[] } | { problem: string } {
  const each = own !== undefined ? "`path`, and `repo` where it isn't the knowledge repository" : `${keys.slice(0, -1).map((k) => `\`${k}\``).join(", ")} and \`${keys.at(-1)}\``;
  if (!Array.isArray(raw)) return { problem: `\`${name}\` must be a list of entries, each with ${each}` };
  if (raw.length > MAX_SOURCES) return { problem: `\`${name}\` lists more than ${MAX_SOURCES} files` };
  const out: ToPin[] = [];
  for (const [i, e] of raw.entries()) {
    const at = `\`${name}[${i}]`;
    if (!e || typeof e !== "object" || Array.isArray(e)) return { problem: `${at}\` must be a mapping with ${each}` };
    const extra = Object.keys(e).find((k) => !(keys as readonly string[]).includes(k));
    if (extra !== undefined) return { problem: `${at}\` has an unknown key \`${extra}\`` };
    const { repo = own, path: said, commit } = e as Record<string, unknown>;
    const bare = typeof said === "string" ? said.replace(/\/$/, "") : said;
    const path = own === undefined ? said : bare;
    if (typeof repo !== "string" || (repo !== own && !SOURCE_REPO_RE.test(repo))) return { problem: `${at}.repo\` must be a repository as \`owner/name\`` };
    // An older Docsworth refuses the page's whole list for it, and a verification record that has it.
    if (path !== bare && validPath(bare)) return { problem: `${at}.path\` ends in \`/\`: write a folder's path without it` };
    if (!validPath(path))
      return {
        problem: `${at}.path\` must be a file's path from the repository's top: \`/\`-separated, with no empty, \`.\` or \`..\` segment, no backslash or control character, and at most 1024 characters`,
      };
    if (keys.includes("commit") && !(unpinned && commit === undefined) && (typeof commit !== "string" || !COMMIT_RE.test(commit)))
      return { problem: `${at}.commit\` must be a full commit id: 40 or 64 lowercase hex characters (quoted, where YAML would read it as a number)` };
    const same = out.findIndex((s) => sameSource(s, { repo, path }));
    if (same >= 0) return { problem: `${at}\` names the same file as \`${name}[${same}]\`` };
    out.push(commit === undefined ? { repo, path } : { repo, path, commit: commit as string });
  }
  return { files: out };
}
