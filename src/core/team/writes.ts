import { GitHubError, type GitHubClient } from "../github.js";
import type { PrLedger } from "./ledger.js";
import { type Person, whoKey } from "./people.js";

// What a person's writes need in team mode, beyond their identity. The server's account opens
// every PR and makes every commit, with the server's token; the person is checked as the caller
// is today (push, owner team, policy, taint) and credited in each commit. A PR is theirs to add
// to only where the ledger says the server opened it for them.

export interface TeamWrites {
  /** The server's account: the author of every PR the server opens. */
  readonly serverLogin: string;
  /** Whether the server's account has push access to the repo; without it, writes are unavailable. */
  readonly serverCanWrite: boolean;
  /** Whether the server's account made a commit, by its author and the logins it credits: the person is then among those. */
  isServer(c: { author: string; email: string; credits: readonly string[] }): boolean;
  /** The person's GitHub user id, for the co-author trailer; null for a guest, whom no commit can credit. */
  readonly userId: number | null;
  /** Whether PR `n`, from `branch`, was opened for this person. */
  owns(n: number, branch: string): boolean;
  /** The login PR `n` was opened for, or null where the server opened it for no one. */
  forOf(n: number): string | null;
  /** Notes PR `n`, from `branch`, as opened for this person (as `login`). Throws where it can't be kept. */
  record(n: number, branch: string, login: string): void;
  /** Counts a comment write of theirs: 0, or how many seconds until one more is allowed (CommentLimit). */
  takeComment(): number;
  /** Whether GitHub says this person (by their user id, never a login that may have passed on) may read `repo`: true, or why a source there isn't read. */
  canRead(repo: string): Promise<true | string>;
}

/** The comment writes one person may make in a minute. */
export const COMMENTS_A_MINUTE = 10;

/** One count per person over every repo of the server: they all spend the server account's GitHub allowance. */
export class CommentLimit {
  private readonly made = new Map<string | number, number[]>();

  constructor(private readonly clock: () => number = Date.now) {}

  /** Counts one now for `who` (`whoKey`): 0, or, where that's one too many, the seconds to wait (and it isn't counted). */
  take(who: string | number): number {
    const now = this.clock();
    const recent = (this.made.get(who) ?? []).filter((t) => now - t < 60_000);
    this.made.set(who, recent);
    if (recent.length >= COMMENTS_A_MINUTE) return Math.max(1, Math.ceil((recent[0]! + 60_000 - now) / 1000));
    recent.push(now);
    return 0;
  }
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
 * that same id (a login can pass to someone else between two reads). A guest (null) may read a public one alone.
 */
export async function personCanRead(gh: GitHubClient, repo: string, userId: number | null): Promise<true | string> {
  try {
    if (!(await gh.getRepo(repo)).private) return true;
    if (userId === null) return CANT_READ;
    const { login } = await gh.getUserById(userId);
    const answer = await gh.getUserPermissionFor(repo, login);
    return answer.userId === userId && answer.permission !== "none" ? true : CANT_READ;
  } catch (err) {
    // Missing, private to the server's account, or not its to ask: all the same to the person.
    if (err instanceof GitHubError && (err.status === 403 || err.status === 404) && !err.rateLimited) return CANT_READ;
    throw err;
  }
}

/** What `GET /user` says of an account besides its login: null where its profile gives none. */
export interface AccountProfile {
  name?: string | null;
  email?: string | null;
}

/**
 * Whether the account `login` made commit `c`. GitHub writes its author as the account's profile
 * name, or its login without one, and its noreply or public address (`profile`, as `GET /user`
 * gives it): the address says so by itself. An account whose email is neither commits with one
 * `GET /user` doesn't give, so then its name does, but only with someone credited, as in every
 * commit the server makes for a person: a name can be anyone's.
 */
export function isAccount(c: { author: string; email: string; credits: readonly string[] }, login: string, profile: AccountProfile = {}): boolean {
  const same = (a: string, b: string | null | undefined) => Boolean(b) && a.toLowerCase() === b!.toLowerCase();
  if (same(c.email, profile.email) || same(c.email.replace(/^\d+\+/, ""), `${login}@users.noreply.github.com`)) return true;
  return c.credits.length > 0 && (same(c.author, login) || same(c.author, profile.name));
}

/** A person's TeamWrites on one repo: the repo's ledger, and the server's client and account. */
export function teamWrites(args: {
  person: Person;
  ledger: PrLedger;
  /** The server's client now: a token replaced since the session opened is the one used. */
  gh: () => GitHubClient;
  serverLogin: string;
  /** The account's profile, once the repo has started (`isAccount`). */
  serverProfile?: () => AccountProfile;
  serverCanWrite: boolean;
  now?: () => Date;
  /** The server's, shared by its repos. Not optional: without it no one's are counted, and nothing would say so. */
  comments: CommentLimit;
}): TeamWrites {
  const { person, ledger, gh } = args;
  const now = args.now ?? (() => new Date());
  const userId = person.guest ? null : person.userId;
  return {
    serverLogin: args.serverLogin,
    serverCanWrite: args.serverCanWrite,
    isServer: (c) => isAccount(c, args.serverLogin, args.serverProfile?.()),
    userId,
    owns: (n, branch) => {
      const e = ledger.get(n);
      return userId !== null && e !== null && e.userId === userId && e.branch === branch;
    },
    forOf: (n) => ledger.get(n)?.login ?? null,
    record: (n, branch, login) => {
      // None of a guest's tools opens one. Were one to, it mustn't be on the record as anybody's.
      if (userId === null) throw new Error("a guest opens no pull request");
      ledger.record({ number: n, branch, userId, login, opened: now().toISOString() });
    },
    takeComment: () => args.comments.take(whoKey(person)),
    // Read live, each time: a person removed from a repository stops reading it at once.
    canRead: (repo) => personCanRead(gh(), repo, userId),
  };
}
