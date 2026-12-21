import { GitHubError, type GitHubClient } from "../github.js";
import type { PrLedger } from "./ledger.js";
import type { Person } from "./people.js";

// What a person's writes need in team mode, beyond their identity. The server's account opens
// every PR and makes every commit, with the server's token; the person is checked as the caller
// is today (push, owner team, policy, taint) and credited in each commit. A PR is theirs to add
// to only where the ledger says the server opened it for them.

export interface TeamWrites {
  /** The server's account: the author of every PR the server opens. */
  readonly serverLogin: string;
  /** Whether the server's account has push access to the repo; without it, writes are unavailable. */
  readonly serverCanWrite: boolean;
  /** The person's GitHub user id, for the co-author trailer. */
  readonly userId: number;
  /** Whether PR `n`, from `branch`, was opened for this person. */
  owns(n: number, branch: string): boolean;
  /** The login PR `n` was opened for, or null where the server opened it for no one. */
  forOf(n: number): string | null;
  /** Notes PR `n`, from `branch`, as opened for this person (as `login`). Throws where it can't be kept. */
  record(n: number, branch: string, login: string): void;
  /** Whether GitHub says this person (by their user id, never a login that may have passed on) may read `repo`: true, or why a source there isn't read. */
  canRead(repo: string): Promise<true | string>;
}

/** Why a source isn't read for a person: one reason for "can't" and "couldn't ask", so neither is told apart. */
export const CANT_READ = "GitHub doesn't show this repository as one you can read, or the server's account can't ask it";

/** The trailer that credits `login` in a commit the server's account makes. */
export function coAuthor(userId: number, login: string): string {
  return `Co-authored-by: ${login} <${userId}+${login}@users.noreply.github.com>`;
}

/** `message` with the trailer as its last line, after a blank one; unchanged without one. */
export function withCredit(message: string, credit: string | null): string {
  return credit ? `${message.trimEnd()}\n\n${credit}` : message;
}

/**
 * Whether the user `userId` may read `repo`, asked with the server's client: a public repo, or
 * a permission above none for their login now, read by their id, on an answer GitHub gives for
 * that same id (a login can pass to someone else between two reads).
 */
export async function personCanRead(gh: GitHubClient, repo: string, userId: number): Promise<true | string> {
  try {
    if (!(await gh.getRepo(repo)).private) return true;
    const { login } = await gh.getUserById(userId);
    const answer = await gh.getUserPermissionFor(repo, login);
    return answer.userId === userId && answer.permission !== "none" ? true : CANT_READ;
  } catch (err) {
    // Missing, private to the server's account, or not its to ask: all the same to the person.
    if (err instanceof GitHubError && (err.status === 403 || err.status === 404) && !err.rateLimited) return CANT_READ;
    throw err;
  }
}

/** A person's TeamWrites on one repo: the repo's ledger, and the server's client and account. */
export function teamWrites(args: {
  person: Person;
  ledger: PrLedger;
  /** The server's client now: a token replaced since the session opened is the one used. */
  gh: () => GitHubClient;
  serverLogin: string;
  serverCanWrite: boolean;
  now?: () => Date;
}): TeamWrites {
  const { person, ledger, gh } = args;
  const now = args.now ?? (() => new Date());
  return {
    serverLogin: args.serverLogin,
    serverCanWrite: args.serverCanWrite,
    userId: person.userId,
    owns: (n, branch) => {
      const e = ledger.get(n);
      return e !== null && e.userId === person.userId && e.branch === branch;
    },
    forOf: (n) => ledger.get(n)?.login ?? null,
    record: (n, branch, login) => ledger.record({ number: n, branch, userId: person.userId, login, opened: now().toISOString() }),
    // Read live, each time: a person removed from a repository stops reading it at once.
    canRead: (repo) => personCanRead(gh(), repo, person.userId),
  };
}
