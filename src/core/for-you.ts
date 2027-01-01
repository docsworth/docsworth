import { type Identity } from "./acl.js";
import { type CommentsView, namesReader, type CommentContext, type ThreadView } from "./comments.js";

// "For you": which comments on a page concern one reader. Worked out from what `viewComments` shows
// them and nothing else, so it can say no more than the page would. Nothing about it is stored, and no
// one is told but the reader who asks.

/** A resolved thread's comments count this long after it's resolved: asked something, people answer and resolve at once. */
export const RESOLVED_FOR_MS = 30 * 86_400_000;

/** Why a comment is for someone, the first that holds: it names them; it answers in a thread they're in; it's in an open thread on their team's page. */
export type Why = "named" | "replied" | "team";

export interface ForYou {
  /** The comment's id. */
  id: string;
  /** Its mark (`CommentView`), which the reader's browser keeps once it has shown them it. */
  mark: string;
  why: Why;
  by: string;
  /** When it was written; where it names them, when it was last. */
  at: string;
  /** Its thread is resolved. */
  resolved?: true;
  /** It reports a problem with the page. */
  problem?: true;
  /** With it: an agent wrote it, for the person it's `by`. */
  agent?: true;
}

/** `threads`' comments that are for `who`, oldest first in each. `team`: the page is one of their teams', and in use. */
export function forYou(threads: readonly ThreadView[], who: Identity, team: boolean, now: Date, mentions?: CommentContext["mentions"]): ForYou[] {
  const since = now.getTime() - RESOLVED_FOR_MS;
  return threads.flatMap((t) => {
    /** They wrote in the thread, or were named in it, before this. */
    let inIt = false;
    const done = t.resolved ? Date.parse(t.resolved.at) : -Infinity;
    const found: ForYou[] = [];
    for (const c of [t, ...t.replies]) {
      const named = namesReader(c.text, who, mentions);
      const why: Why | null = named ? "named" : inIt ? "replied" : team && t.open ? "team" : null;
      const recent = Math.max(done, Date.parse(c.edited ?? c.at)) >= since;
      if (why && !c.mine && !c.deleted && (t.open || recent)) found.push({ id: c.id, mark: c.mark, why, by: c.by, at: (named && c.edited) || c.at, ...(t.open ? {} : { resolved: true as const }), ...(c === t && t.problem ? { problem: true as const, ...(t.agent ? { agent: true as const } : {}) } : {}) });
      inIt ||= named || c.mine;
    }
    return found;
  });
}

/** What viewing `view`'s comments cost, by what its reader is shown: a text they aren't counts as the longest there is, whatever it says. */
export const costOf = (view: CommentsView, least: number, most: number): number =>
  view.threads.flatMap((t) => [t, ...t.replies]).reduce((n, c) => n + (c.text === null ? most : Math.max(c.text.length, least)), 0);
