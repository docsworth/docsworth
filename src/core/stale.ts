import { changedSinceVerified } from "./changed-since.js";
import { pageStatus } from "./gate.js";
import type { Page, Repo } from "./repo.js";
import type { SlaState } from "./sla.js";
import { type ChangedSource, changedOf, type PageSourceReport } from "./sources.js";

export interface StaleEntry {
  id: string;
  title: string;
  path: string;
  owner_team: string;
  status: Page["status"];
  /** `changed`: citable, and its text changed since it was verified (`listChanged`). */
  reason: "overdue" | "unverified" | "unowned" | "changed";
  due: string | null;
  detail: string;
  /** Agents' `stale` (local mode): a change waits on the page, and this entry is its verified version's. */
  pending?: true;
}

const daysAgo = (n: number) => `${n} ${n === 1 ? "day" : "days"} ago`;

/**
 * Pages past their SLA or without a resolvable team owner (§4.2 `stale`). Deprecated
 * pages are retired and never reported. Callers pass an ACL-filtered page list.
 */
export function listStale(pages: Page[], repo: Repo, now: Date, ownerTeam?: string): StaleEntry[] {
  const out: StaleEntry[] = [];
  for (const page of pages) {
    if (page.status === "deprecated") continue;
    if (ownerTeam && page.owner_team !== ownerTeam) continue;
    const s = pageStatus(page, repo, now);
    const base = { id: page.id, title: page.title, path: page.path, owner_team: page.owner_team, status: page.status, due: s.sla.due };
    if (!s.owned) out.push({ ...base, reason: "unowned", detail: s.ownership_problem ?? "unowned" });
    else if (s.sla.state === "overdue")
      out.push({ ...base, reason: "overdue", detail: `due ${s.sla.due}, ${daysAgo(-(s.sla.days_until_due ?? 0))}` });
    else if (s.sla.state === "unverified") out.push({ ...base, reason: "unverified", detail: "no valid last_verified" });
  }
  return out.sort((a, b) => (a.due ?? "").localeCompare(b.due ?? ""));
}

/**
 * The citable pages whose text changed since they were verified (changed-since.ts), the longest
 * verified first, for their owners to read again and verify. None is in `listStale`, whose pages
 * aren't citable. Callers pass an ACL-filtered page list.
 */
export function listChanged(pages: Page[], repo: Repo, now: Date, ownerTeam?: string): StaleEntry[] {
  const { changed } = changedSinceVerified(repo, now);
  return pages
    .filter((p) => changed.has(p) && (!ownerTeam || p.owner_team === ownerTeam) && pageStatus(p, repo, now).citable)
    .sort((a, b) => a.last_verified.localeCompare(b.last_verified) || a.path.localeCompare(b.path))
    .map((p) => ({
      id: p.id,
      title: p.title,
      path: p.path,
      owner_team: p.owner_team,
      status: p.status,
      due: pageStatus(p, repo, now).sla.due,
      reason: "changed",
      detail: `changed since it was verified on ${p.last_verified}`,
    }));
}

export interface DraftEntry {
  id: string;
  title: string;
  path: string;
  owner_team: string;
  /** When the content last changed: a draft's `last_verified`, which adopt takes from history. */
  changed: string;
  sla_state: SlaState;
}

/**
 * The verify queue (`docsworth drafts`): every draft, newest content first, then by path.
 * Only loaded pages: a draft whose frontmatter is invalid is a lint error, not an entry.
 * Callers pass an ACL-filtered page list.
 */
export function listDrafts(pages: Page[], repo: Repo, now: Date, ownerTeam?: string): DraftEntry[] {
  return pages
    .filter((p) => p.status === "draft" && (!ownerTeam || p.owner_team === ownerTeam))
    .map((p) => ({ id: p.id, title: p.title, path: p.path, owner_team: p.owner_team, changed: p.last_verified, sla_state: pageStatus(p, repo, now).sla.state }))
    .sort((a, b) => b.changed.localeCompare(a.changed) || a.path.localeCompare(b.path));
}

/**
 * What `stale` read of a draft's sources: one changed since its pin (re-sync the draft before
 * verifying it), all unchanged, some not read (and none changed), or it names none.
 */
export type DraftSourceState = "changed" | "unchanged" | "unchecked" | "none";

export interface DraftWithSources extends DraftEntry {
  source: DraftSourceState;
  changed_sources: ChangedSource[];
}

/** Each draft with what its sources' reports say: `reports` from `checkSources` on the drafts. A malformed `sources` is unchecked. */
export function withSourceStates(drafts: DraftEntry[], reports: PageSourceReport[]): DraftWithSources[] {
  const byPath = new Map(reports.map((r) => [r.path, r]));
  return drafts.map((d) => {
    const r = byPath.get(d.path);
    if (!r) return { ...d, source: "none" as const, changed_sources: [] };
    const changed = changedOf(r);
    const unread = r.problem !== null || r.sources.some((s) => s.outcome.state === "unchecked");
    return { ...d, source: changed.length ? ("changed" as const) : unread ? ("unchecked" as const) : ("unchanged" as const), changed_sources: changed };
  });
}
