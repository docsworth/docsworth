import { z } from "zod";
import { DURATION_RE, parseDate } from "./duration.js";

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
export const OPTIONAL_FIELDS = ["supersedes", "applies_to", "acl", "description", "sources"] as const;
/** The fields `propose_edit`'s `frontmatter` sets: the page's own, none that names another page or decides who sees it. */
export const EDITABLE_FIELDS = ["title", "type", "status", "review_every", "description"] as const;

/** Default ACL: anyone with read access to the knowledge repo. */
export const ACL_INTERNAL = "internal";

/** A team slug, or `internal` (owner_team, acl). */
export const SLUG_RE = /^[a-z0-9][a-z0-9_-]*$/;
/** A page id: lowercase letters, digits and dashes. */
export const ID_RE = /^[a-z0-9][a-z0-9-]*$/;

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

/** A file a page describes, in another repository, and the commit the page was verified against. */
export interface Source {
  /** `owner/name`, on the GitHub the config names. */
  repo: string;
  /** A regular file, from the repository's top. */
  path: string;
  /** The full commit id. */
  commit: string;
}

export const MAX_SOURCES = 20;
const SOURCE_KEYS = new Set(["repo", "path", "commit"]);
/** GitHub's owner (letters, digits, `-`, and `_` on Enterprise) and repository name. */
export const SOURCE_REPO_RE = /^[A-Za-z0-9_][A-Za-z0-9_-]{0,38}\/(?!\.\.?$)[A-Za-z0-9._-]{1,100}$/;
export const COMMIT_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const PATH_BAD = /[\\\u0000-\u001f\u007f-\u009f\u2028\u2029]/;

export const validPath = (p: unknown): p is string =>
  typeof p === "string" && p.length >= 1 && p.length <= 1024 && !PATH_BAD.test(p) && p.split("/").every((seg) => seg !== "" && seg !== "." && seg !== "..");

/**
 * A page's `sources` field (docs/format-spec.md, "Sources"), or the first problem with it. Kept
 * out of FrontmatterSchema: sources never decide what is served or cited, so a malformed field
 * is a lint error on a page that still loads.
 */
export function parseSources(raw: unknown): { sources: Source[] } | { problem: string } {
  if (!Array.isArray(raw)) return { problem: "`sources` must be a list of entries, each with `repo`, `path` and `commit`" };
  if (raw.length > MAX_SOURCES) return { problem: `\`sources\` lists more than ${MAX_SOURCES} files` };
  const out: Source[] = [];
  for (const [i, e] of raw.entries()) {
    const at = `\`sources[${i}]`;
    if (!e || typeof e !== "object" || Array.isArray(e)) return { problem: `${at}\` must be a mapping with \`repo\`, \`path\` and \`commit\`` };
    const extra = Object.keys(e).find((k) => !SOURCE_KEYS.has(k));
    if (extra !== undefined) return { problem: `${at}\` has an unknown key \`${extra}\`` };
    const { repo, path, commit } = e as Record<string, unknown>;
    if (typeof repo !== "string" || !SOURCE_REPO_RE.test(repo)) return { problem: `${at}.repo\` must be a repository as \`owner/name\`` };
    if (!validPath(path))
      return {
        problem: `${at}.path\` must be a file's path from the repository's top: \`/\`-separated, with no empty, \`.\` or \`..\` segment, no backslash or control character, and at most 1024 characters`,
      };
    if (typeof commit !== "string" || !COMMIT_RE.test(commit))
      return { problem: `${at}.commit\` must be a full commit id: 40 or 64 lowercase hex characters (quoted, where YAML would read it as a number)` };
    const same = out.findIndex((s) => s.repo.toLowerCase() === repo.toLowerCase() && s.path === path);
    if (same >= 0) return { problem: `${at}\` names the same file as \`sources[${same}]\`` };
    out.push({ repo, path, commit });
  }
  return { sources: out };
}
