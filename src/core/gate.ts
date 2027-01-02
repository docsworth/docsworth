import { describeOwnershipProblem, resolveTeamOwner } from "./codeowners.js";
import { parseDate, utcToday } from "./duration.js";
import type { Page, Repo } from "./repo.js";
import { computeSla, type Sla, withinSla } from "./sla.js";

export interface PageStatus {
  sla: Sla;
  /** CODEOWNERS resolves to exactly one team of the org, and it equals owner_team. */
  owned: boolean;
  ownership_problem?: string;
  /** May an agent cite this page? canonical + within SLA + owned. Not configurable. */
  citable: boolean;
  /** Why it is not citable, phrased for an agent's answer ("excluded: …"). */
  gate_reason?: string;
}

/**
 * The citation gate. Hard-coded on purpose (spec R11): no config may widen it, because
 * a gate a team can switch off is the "rebuild Confluence with vectors" failure mode.
 */
export function pageStatus(page: Page, repo: Repo, now: Date): PageStatus {
  const sla: Sla = page.verified_since ? { state: "unverified", due: null, days_until_due: null } : computeSla(page.last_verified, page.review_every, now, repo.config.sla.due_soon_days);
  const own = resolveTeamOwner(repo.codeowners, page.path, repo.config.github.org);
  const owned = own.ok && own.team === page.owner_team.toLowerCase();
  const ownership_problem = own.ok
    ? owned
      ? undefined
      : `owner_team is \`${page.owner_team}\` but CODEOWNERS assigns @${repo.config.github.org}/${own.team}`
    : describeOwnershipProblem(own.problem, repo.config.github.org);

  let gate_reason: string | undefined;
  if (page.status !== "canonical") gate_reason = `status is ${page.status}`;
  else if (!withinSla(sla.state))
    gate_reason =
      sla.state === "overdue" ? `past review date (due ${sla.due}), owned by ${page.owner_team}` : (sinceThen(page) ?? "never verified");
  else if (!owned) gate_reason = `ownership unresolved: ${ownership_problem}`;

  return { sla, owned, ownership_problem, citable: gate_reason === undefined, gate_reason };
}

/**
 * A gate reason as a guest is told it. Where a page's owner doesn't resolve, the reason says what CODEOWNERS has for its
 * path: another team, someone's login, a pattern. That's the repository's, which a guest hasn't.
 */
export const reasonForGuest = (reason: string): string => reason.replace(/^(ownership unresolved):[^]*$/, "$1");

/**
 * Mark the canonical pages verified after the day `now` pins, and give them: for `--as-of` a day gone by, whose pages are read
 * as they are today. How each stood then, today's file doesn't say, so none counts as verified by then. Only where a day was
 * asked about: read by the real clock, a date someone wrote a day ahead of UTC still counts.
 */
export function markVerifiedSince(repo: Repo, now: Date): Page[] {
  const day = utcToday(now);
  // As days, not as text: the schema takes a date with spaces around it.
  const since = repo.pages.filter((p) => p.status === "canonical" && parseDate(p.last_verified)! > day);
  for (const p of since) p.verified_since = true;
  return since;
}

/** What's said of such a page where one never verified is said to be so. */
export const sinceThen = (page: Page): string | undefined => (page.verified_since ? `verified since, on ${page.last_verified.trim()}` : undefined);
