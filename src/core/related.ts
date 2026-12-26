import { type Page, type Repo, resolveLink } from "./repo.js";

// Which pages are related to one, for the web app's rail. No model: a page is related when it shares
// an `applies_to` label with this one, or links to, or is linked from, the same pages.

/** A page with more links than this, one way, says nothing of what's at their other ends: it's a list, or what everything links to. */
export const HUB_LINKS = 10;

export interface Related {
  page: Page;
  /** The labels both carry. */
  labels: string[];
  /** The pages both link to, or are both linked from. */
  via: Page[];
}

/**
 * The pages of `pool` related to `page`, in no order, reading only `pool` and `page`: a link through
 * a page outside it counts for nothing. Leaves out retired pages, and those `page` already links to
 * or is linked from.
 */
export function relatedPages(page: Page, pool: readonly Page[], repo: Repo): Related[] {
  const within = new Set([page, ...pool]);
  const to = new Map<Page, Set<Page>>();
  const from = new Map<Page, Set<Page>>();
  for (const p of within) {
    const targets = new Set<Page>();
    for (const l of p.links) {
      const t = repo.byPath.get(resolveLink(p.path, l));
      if (t && t !== p && within.has(t)) targets.add(t);
    }
    to.set(p, targets);
    for (const t of targets) from.set(t, (from.get(t) ?? new Set()).add(p));
  }
  const none: ReadonlySet<Page> = new Set();
  const linked = (m: Map<Page, Set<Page>>, p: Page) => m.get(p) ?? none;

  const via = new Map<Page, Set<Page>>();
  const count = (ends: ReadonlySet<Page>, through: Page) => {
    if (ends.size <= HUB_LINKS) for (const p of ends) via.set(p, (via.get(p) ?? new Set()).add(through));
  };
  for (const t of linked(to, page)) count(linked(from, t), t);
  for (const s of linked(from, page)) count(linked(to, s), s);

  const mine = new Set(page.applies_to ?? []);
  return pool.flatMap((p) => {
    if (p === page || p.status === "deprecated" || linked(to, page).has(p) || linked(from, page).has(p)) return [];
    const labels = [...new Set(p.applies_to ?? [])].filter((l) => mine.has(l));
    const shared = [...(via.get(p) ?? none)];
    return labels.length || shared.length ? [{ page: p, labels, via: shared }] : [];
  });
}
