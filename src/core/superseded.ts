import { type Page, type Repo, served } from "./repo.js";

// The pages that replace a page: `supersedes`, read from the replaced page's side
// (docs/format-spec.md, "Replaced pages"). Each is judged by the version agents are served.

/** Each id to the pages that list it in `supersedes`, drafts left out: a draft hasn't replaced anything yet. */
const LISTED = new WeakMap<Repo, Map<string, Page[]>>();

function listing(repo: Repo): Map<string, Page[]> {
  let by = LISTED.get(repo);
  if (!by) {
    LISTED.set(repo, (by = new Map()));
    for (const page of repo.pages) {
      const { status, supersedes = [] } = served(repo, page);
      if (status === "draft") continue;
      for (const id of supersedes) {
        const pages = by.get(id);
        if (pages) pages.push(page);
        else by.set(id, [page]);
      }
    }
  }
  return by;
}

export interface Replacements {
  /** The canonical pages that replace it. */
  pages: Page[];
  /** The deprecated ones met in looking for them, wherever they led: naming a page beyond one tells what that one lists. */
  through: Page[];
}

/**
 * What replaces `page`, as someone who `sees` only some pages can be told of it. A deprecated page no
 * longer replaces anything, but leads on to what replaced it. A page they can't see leads nowhere: a
 * page reached through it would tell of a link that only the hidden page has.
 */
export function replacedBy(repo: Repo, page: Pick<Page, "id">, sees: (page: Page) => boolean = () => true): Replacements {
  const by = listing(repo);
  const pages: Page[] = [];
  const through: Page[] = [];
  const met = new Set([page.id]);
  const next = [page.id];
  for (const id of next)
    for (const p of by.get(id) ?? []) {
      if (met.has(p.id) || !sees(p)) continue;
      met.add(p.id);
      if (served(repo, p).status === "canonical") pages.push(p);
      else {
        through.push(p);
        next.push(p.id);
      }
    }
  return { pages, through };
}
