import { stringify } from "yaml";
import { resolveTeamOwner } from "./codeowners.js";
import { formatDate, utcToday } from "./duration.js";
import { fromRoot } from "./from-root.js";
import { sourcesLines } from "./frontmatter.js";
import type { Collection, Written } from "./page-fields.js";
import { isPage, parsePage, type Repo } from "./repo.js";
import { ACL_INTERNAL, type PageType, type Source } from "./schema.js";
import { NEW_PAGE_DIR } from "./templates.js";
import { setPageFields, WriteError } from "./writes.js";

// A new page, built so that it lints where it lands: a path under the knowledge root that
// CODEOWNERS assigns to the owning team, frontmatter serialized by the YAML library (a
// title can't add keys), and the result parsed back as a page before anything is written.
// Pro's promote and core's draft_page both build pages here. It reports a problem rather
// than throwing, so each caller says it in its own words (a CLI flag, a tool argument) and
// decides which problems to keep to itself.

export type NewPageType = Exclude<PageType, "adr">;
// Both live with draft_page's naming (draft-name.ts, which the web app imports too).
export { NEW_PAGE_PREFIX, slugify } from "./draft-name.js";
export { NEW_PAGE_DIR };

export interface NewPageInput {
  type: PageType;
  title: string;
  id: string;
  /** The file name's stem: `<dir>/<slug>.md`, or `<dir>/<slug>/index.md` for a service in its default directory. */
  slug: string;
  ownerTeam: string;
  status: "canonical" | "draft";
  /** A directory under the knowledge root (`fromRoot`); the type's default when absent. */
  dir?: string;
  acl?: string;
  description?: string;
  /** Ids of the pages it replaces: none when absent or empty. */
  supersedes?: readonly string[];
  /** The files it describes, each at the commit looked up for it: none when absent or empty. */
  sources?: readonly Source[];
  /** Where its truth lives (`source_of_truth`), where that's been said. */
  truth?: string;
  /** What it says of the fields of the collection it goes in (`fitFields`). */
  fields?: { values: Record<string, Written | null>; of: Collection };
  reviewEvery?: string;
  body: string;
  now: Date;
}

export type NewPageProblem =
  | { kind: "adr" }
  | { kind: "bad_dir" }
  | { kind: "id_taken"; path: string }
  | { kind: "path_taken"; path: string }
  | { kind: "owner_mismatch"; path: string; assigned: string | null }
  | { kind: "invalid"; issues: string[] };

export type NewPage = { ok: true; path: string; id: string; content: string } | { ok: false; problem: NewPageProblem };

/**
 * Where a new page of `type` lands, or null for a `dir` that would leave the knowledge root: an
 * absolute path, a backslash, or an empty or dot segment.
 */
export function newPagePath(root: string, type: NewPageType, dir: string | undefined, slug: string): string | null {
  const at = (dir ?? NEW_PAGE_DIR[type]).replace(/\/+$/g, "");
  if (!at || at.startsWith("/") || at.includes("\\") || at.split("/").some((seg) => seg === "" || seg === "." || seg === "..")) return null;
  if (type === "service" && dir === undefined) return `${root}/${at}/${slug}/index.md`;
  const under = dir === undefined ? at : fromRoot(root, at);
  return `${root}/${under && `${under}/`}${slug}.md`;
}

export function buildNewPage(repo: Repo, input: NewPageInput): NewPage {
  const fail = (problem: NewPageProblem): NewPage => ({ ok: false, problem });
  if (input.type === "adr") return fail({ kind: "adr" });
  const type = input.type;
  const taken = repo.byId.get(input.id);
  if (taken) return fail({ kind: "id_taken", path: taken.path });
  const path = newPagePath(repo.config.knowledge_root, type, input.dir, input.slug);
  if (path === null) return fail({ kind: "bad_dir" });
  if (repo.byPath.has(path)) return fail({ kind: "path_taken", path });

  // The page must pass lint where it lands: CODEOWNERS has to assign this team there.
  const own = resolveTeamOwner(repo.codeowners, path, repo.config.github.org);
  if (!own.ok || own.team !== input.ownerTeam) return fail({ kind: "owner_mismatch", path, assigned: own.ok ? own.team : null });

  const fm = {
    title: input.title,
    id: input.id,
    type,
    status: input.status,
    owner_team: input.ownerTeam,
    last_verified: formatDate(utcToday(input.now)),
    review_every: input.reviewEvery ?? "90d",
    ...(input.supersedes?.length ? { supersedes: input.supersedes } : {}),
    ...(input.acl && input.acl !== ACL_INTERNAL ? { acl: input.acl } : {}),
    ...(input.description !== undefined ? { description: input.description } : {}),
    ...(input.truth !== undefined ? { source_of_truth: input.truth } : {}),
  };
  const written = `---\n${stringify(fm)}${input.sources?.length ? sourcesLines(input.sources, "\n") : ""}---\n${input.body}`;
  let content = written;
  try {
    if (input.fields) content = setPageFields(written, input.fields.values, input.fields.of);
  } catch (err) {
    if (err instanceof WriteError) return fail({ kind: "invalid", issues: [err.message] }); // together they're over what frontmatter may be
    throw err;
  }
  const parsed = parsePage(path, content);
  if (!isPage(parsed)) return fail({ kind: "invalid", issues: parsed.issues.map((i) => i.message) });
  return { ok: true, path, id: input.id, content };
}
