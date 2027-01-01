import { daysBetween, formatDate, parseDate, utcToday } from "./duration.js";
import type { Page } from "./repo.js";

// How long a flag on a page has waited for its team: a review date gone by, a source that changed, a problem
// reported. "Since when" is only ever a day Docsworth knows: a due date, the day GitHub's own record has a change
// coming onto a branch, the time Docsworth wrote on a report. Never a commit's date, which is whatever a machine said.

/** A day, YYYY-MM-DD in UTC; `before`: that one or an earlier, as far back as is known. */
export interface Day {
  day: string;
  before?: true;
}
export interface Waiting {
  since: string;
  /** Days since then; with `before`, at least so many. */
  days: number;
  before?: true;
}

/** A day still to come, by a clock ahead of this one or for an earlier `now`, is today's. */
export function ago({ day, before }: Day, now: Date): Waiting {
  const today = utcToday(now);
  const days = Math.max(0, daysBetween(parseDate(day)!, today));
  return { since: days ? day : formatDate(today), days, ...(before ? { before } : {}) };
}

/**
 * How long a flag up since `from` has waited on `page`: from its last verification, where that's later, since whoever
 * verified the page had the flag before them.
 */
export function waiting(from: Day, page: Pick<Page, "status" | "last_verified">, now: Date): Waiting {
  const verified = page.status === "canonical" ? page.last_verified.trim() : "";
  return ago(verified > from.day ? { day: verified } : from, now);
}

const daysText = (n: number) => `${n} ${n === 1 ? "day" : "days"}`;

/** "waiting 58 days, since 2026-11-03", "since today"; or, where it can't be told, that. */
export function waitingText(w: Waiting | null): string {
  if (!w) return "since when, GitHub doesn't say";
  if (w.days === 0) return w.before ? `since ${w.since} or earlier` : `since today, ${w.since}`;
  return `waiting ${daysText(w.days)}${w.before ? " or more" : ""}, since ${w.since}${w.before ? " or earlier" : ""}`;
}

/** "58 days ago, on 2026-11-03"; or, where it can't be told, that. */
export function sinceWhen(w: Waiting | null): string {
  if (!w) return "GitHub doesn't say since when";
  if (w.days === 0) return w.before ? `${w.since} or earlier` : `today, ${w.since}`;
  return `${daysText(w.days)} ago${w.before ? " or more" : ""}, on ${w.since}${w.before ? " or earlier" : ""}`;
}
