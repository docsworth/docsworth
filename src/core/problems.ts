import { CommentStore } from "./comment-store.js";
import { type Author, openReports } from "./comments.js";
import { pageStatus } from "./gate.js";
import type { Page, Repo } from "./repo.js";
import type { StaleEntry } from "./stale.js";
import { type Waiting, waiting } from "./waiting.js";

// The problems reported with a page, for its owners in the terminal (`docsworth stale`): who reported one
// and when, never what they say. Apart from stale.ts, which agents' `stale` reads too: they're told of a
// report by `read` alone.

export interface ProblemEntry extends Omit<StaleEntry, "reason"> {
  reason: "problem_reported";
  /** The open reports, oldest first. `agent`: one an agent wrote for them. */
  problems: { by: string; at: string; agent?: true }[];
  /** How long the first that's still open has waited: since it was made, or opened again, or the page was verified, whichever came last. */
  waiting: Waiting;
}

/** Reports a line names; it says how many more there are. */
const NAMED = 3;

/**
 * Who a report is by. Agents run this command too, and anyone with push can write the branch: so on GitHub only
 * what could be a login is given, and never other words that stand where one should.
 */
const LOGIN = /^[a-z0-9][a-z0-9_-]{0,38}$/i;
const nameOf = (by: Author, github: boolean): string => ("guest" in by ? "a guest" : !github && "name" in by ? by.name : "login" in by && LOGIN.test(by.login) ? by.login : "someone");

/**
 * Those of `pages` with an open report, the one that has waited longest first, from the comments as `repo`'s clone
 * last fetched them, or the folder's. `unread`: how many have comments that can't be read.
 */
export function listProblems(pages: readonly Page[], repo: Repo, now: Date): { entries: ProblemEntry[]; unread: number } {
  const store = new CommentStore(repo.root, { open: true });
  const slug = repo.config.github.repo ?? null;
  const entries: ProblemEntry[] = [];
  let unread = 0;
  for (const page of pages) {
    const file = store.known(page.id, slug);
    if (file === "unread") unread++;
    if (!file || file === "unread") continue;
    const open = openReports(file, page.acl);
    const problems = open.map(({ report: c }) => ({ by: nameOf(c.by, slug !== null), at: c.at, ...(c.agent ? { agent: true as const } : {}) }));
    if (!problems.length) continue;
    const said = problems.slice(0, NAMED).map((p) => `${p.agent ? "by an agent for" : "by"} ${p.by} on ${p.at.slice(0, 10)}`);
    const more = problems.length - said.length;
    entries.push({
      id: page.id,
      title: page.title,
      path: page.path,
      owner_team: page.owner_team,
      status: page.status,
      reason: "problem_reported",
      due: pageStatus(page, repo, now).sla.due,
      detail: `reported ${said.join(", ")}${more ? `, and ${more} more` : ""}`,
      problems,
      waiting: waiting({ day: open.map((r) => r.since.slice(0, 10)).sort()[0]! }, page, now),
    });
  }
  return { entries: entries.sort((a, b) => Date.parse(a.problems[0]!.at) - Date.parse(b.problems[0]!.at) || a.path.localeCompare(b.path)), unread };
}

/** What's said on stderr of `n` pages whose comments couldn't be read; null for none. */
export const problemsUnread = (n: number): string | null => (n ? `couldn't read the comments on ${n} ${n === 1 ? "page" : "pages"}, so a problem reported there isn't listed; a newer Docsworth may have written them` : null);
