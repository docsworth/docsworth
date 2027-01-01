import type { ChangedSince } from "./changed-since.js";
import type { Page } from "./repo.js";
import { sameSource, type Source } from "./schema.js";

// Whether anyone checked a page against a file it names (docs/format-spec.md, "Sources"). A file can be
// named with no check: `propose_edit` and an edit by hand both do. And a verification leaves the commit
// of a file it couldn't read, so a file being on the version that was verified proves nothing either.
// What does is that the verification brought the commit.

/** True or false where it's known; null where it can't be told, which is never said as either. */
export function checkedAgainst(page: Page, source: Source, { named }: Pick<ChangedSince, "named">): boolean | null {
  // A draft was never verified, nor is a deprecated page now.
  if (page.status !== "canonical") return false;
  const then = named.get(page);
  if (page.verification) {
    // A record holds the files it could read, at the commits it read them at, and what an earlier one had.
    if (page.verification.sources?.some((p) => sameSource(p, source) && p.to === source.commit)) return true;
    return then && !then.verified.some((s) => sameSource(s, source)) ? false : null;
  }
  const has = (files: readonly Source[]) => files.some((s) => sameSource(s, source) && s.commit === source.commit);
  if (!then) return null;
  if (!has(then.verified)) return false;
  // Both have it: the verification may have left it, or found its repository at that commit still.
  return then.before === null || (then.before && !has(then.before)) ? true : null;
}
