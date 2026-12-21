import { splitFrontmatter } from "./frontmatter.js";
import { setFields, WriteError } from "./writes.js";

// The draft rule (local mode). On GitHub, a person on the owning team merging the PR stands between
// an agent's text and a citation. Locally no one merges, so the citation gate's own rule stands in:
// a page is cited only when canonical, and only a person makes it canonical again (verify).

/** A write that would make a page canonical, refused: in local mode only verify does that. */
export const CANONICAL_BY_VERIFY = "in local mode a person makes a page canonical: verify it in the web app, or with `docsworth verify`";

/**
 * The page's text after a change, by the draft rule, or why it's refused. `before` and `after` are
 * the page's file before and after the change; `changed` says whether the change counts (its text,
 * or a file attached), which a move's own link rewrites don't.
 *
 * - A change can't make a page canonical that wasn't: by `frontmatter`, `content`, or `edits` to the
 *   frontmatter.
 * - A change to a canonical page makes it a draft, in the same write. A page the change makes
 *   deprecated, or that wasn't canonical, keeps the status it's given.
 */
export function draftRule(before: string, after: string, changed = after !== before): { text: string } | { refused: string } {
  const was = splitFrontmatter(before, { quiet: true }).data?.status;
  const is = splitFrontmatter(after, { quiet: true }).data?.status;
  if (is === "canonical" && was !== "canonical") return { refused: CANONICAL_BY_VERIFY };
  if (!changed || was !== "canonical" || is !== "canonical") return { text: after };
  try {
    return { text: setFields(after, { status: "draft" }) };
  } catch (err) {
    // The frontmatter can't be set field by field (a flow mapping, say): the change can't be made a draft.
    if (err instanceof WriteError) return { refused: `a change to a canonical page makes it a draft, and this page's frontmatter can't be set field by field: ${err.message}` };
    throw err;
  }
}
