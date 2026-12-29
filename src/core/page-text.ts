import { canSee, type Identity, redactLinks, RESTRICTED } from "./acl.js";
import { type MirrorPage, redactHiddenLinks } from "./mirror-view.js";
import type { Repo } from "./repo.js";

/**
 * `text` on the repo page at `from`, as `who` may see it: links to pages, or mirrored pages, they
 * can't see redacted. A page's own text, its comments' and what a channel is told all go through
 * this, so they can't differ.
 */
export function textFor(repo: Repo, mirror: readonly MirrorPage[], from: string, who: Identity, text: string): string {
  const shown = redactLinks(text, from, repo, who);
  return mirror.length ? redactHiddenLinks(shown, mirror.filter((m) => !canSee(m, who)), RESTRICTED) : shown;
}
