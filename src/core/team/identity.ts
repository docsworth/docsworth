import type { Identity } from "../acl.js";
import { IdentityError, NoAccess } from "../errors.js";
import { GitHubError, type GitHubClient, parseSsoHeader } from "../github.js";
import type { MirrorPage } from "../mirror-view.js";
import type { Repo } from "../repo.js";
import type { IdentitySource } from "../service.js";
import type { Guest } from "./people.js";
import type { RepoAccess } from "./routes.js";

// A person's identity on one repo, in team mode, from what GitHub tells the server's account:
// their current login by their user id (a rename keeps access; whoever takes the old login gets
// none), their permission on the repo, and which of the teams the repo names list them. The
// teams' member lists are read once for everyone (TeamDirectory), so the cost doesn't grow with
// the number of people. Nothing GitHub said is used for longer than identity_cache_seconds after
// it said it: an identity expires when the oldest read it was built from does.

/** The teams a repo names: its pages' audiences and owners, and its policy's allowlists and admins. */
export function namedTeams(repo: Repo, mirror: readonly MirrorPage[] = []): Set<string> {
  const out = new Set<string>();
  const add = (t: string | undefined) => {
    if (t && t.toLowerCase() !== "internal") out.add(t.toLowerCase());
  };
  for (const p of repo.pages) {
    add(p.acl);
    add(p.owner_team);
  }
  for (const m of mirror) add(m.acl);
  const policy = repo.config.policy;
  add(policy.admins);
  for (const rule of Object.values(policy.tools)) for (const t of rule?.teams ?? []) add(t);
  return out;
}

interface Listed {
  /** Members' user ids (a login can pass to someone else; an id can't); null where the server's account couldn't list the team. */
  members: Set<number> | null;
  at: number;
}

/** The member lists of an org's teams, as the server's account reads them, each kept for `ttlMs`. */
export class TeamDirectory {
  private readonly lists = new Map<string, Listed>();
  private readonly reading = new Map<string, Promise<Listed>>();

  constructor(
    private readonly gh: () => GitHubClient,
    private readonly org: string,
    private readonly ttlMs: number,
    private readonly clock: () => number = Date.now,
  ) {}

  /**
   * The teams among `named` that list the user `userId`, and when the oldest list it read from
   * was read. `fresh` reads every list now. A team the server's account can't list lists no one,
   * and is a warning (`warnings`); GitHub not answering fails closed.
   */
  async teamsOf(userId: number, named: Iterable<string>, fresh = false): Promise<{ teams: Set<string>; oldest: number }> {
    const teams = new Set<string>();
    let oldest = Number.POSITIVE_INFINITY;
    await Promise.all(
      [...named].map(async (team) => {
        const listed = await this.list(team, fresh);
        oldest = Math.min(oldest, listed.at);
        if (listed.members?.has(userId)) teams.add(team);
      }),
    );
    return { teams, oldest };
  }

  /** Whether GitHub has listed `team`'s members to the server's account, at the last read. */
  listed(team: string): boolean {
    return Boolean(this.lists.get(team)?.members);
  }

  /** The named teams the server's account couldn't list, by their last reads. */
  warnings(named: Iterable<string>): string[] {
    return [...named]
      .filter((t) => this.lists.get(t)?.members === null)
      .sort()
      .map((t) => `the server's account can't list @${this.org}/${t} (a secret team it isn't on, or one that doesn't exist), so its pages are hidden from everyone`);
  }

  private list(team: string, fresh: boolean): Promise<Listed> {
    const known = this.lists.get(team);
    if (!fresh && known && this.clock() - known.at < this.ttlMs) return Promise.resolve(known);
    // One read at a time per team, shared by everyone asking; a fresh ask waits for none begun before it.
    const inFlight = this.reading.get(team);
    if (inFlight && !fresh) return inFlight;
    const at = this.clock();
    const p = (async (): Promise<Listed> => {
      let members: Set<number> | null;
      try {
        members = new Set(await this.gh().listTeamMemberIds(this.org, team));
      } catch (err) {
        if (!(err instanceof GitHubError) || err.rateLimited || parseSsoHeader(err.headers?.get("x-github-sso") ?? null).required || (err.status !== 404 && err.status !== 403)) throw failed(err, `@${this.org}/${team}'s members`);
        members = null;
      }
      const listed = { members, at };
      // A read begun before a newer one finished doesn't replace it.
      const known = this.lists.get(team);
      if (!known || known.at <= at) this.lists.set(team, listed);
      return listed;
    })();
    this.reading.set(team, p);
    void p.finally(() => {
      if (this.reading.get(team) === p) this.reading.delete(team);
    }).catch(() => {});
    return p;
  }
}

/** GitHub refused the server's token itself (401): revoked, expired, or replaced by signing in again. */
export class ServerTokenRejected extends IdentityError {}

/** A GitHub read that failed, as the identity error it fails closed with. */
function failed(err: unknown, what: string): IdentityError {
  if (err instanceof IdentityError) return err;
  if (err instanceof GitHubError) {
    if (err.status === 401) return new ServerTokenRejected(`GitHub refused the server's token (401) reading ${what}`);
    if (err.rateLimited) return new IdentityError(`GitHub's rate limit for the server's account is reached${err.retryAfter !== null ? `; it lifts in ${Math.ceil(err.retryAfter / 60)} min` : ""}, so access can't be checked until then`);
    const sso = parseSsoHeader(err.headers?.get("x-github-sso") ?? null);
    if (sso.required) return new IdentityError("the server's account isn't authorized for the org's SAML single sign-on, so access can't be checked");
    return new IdentityError(`couldn't read ${what} from GitHub (${err.status || "no answer"})`);
  }
  return new IdentityError(`couldn't read ${what} from GitHub: ${(err as Error)?.message ?? String(err)}`);
}

const WRITES = new Set(["write", "maintain", "admin"]);

/** What a GitHub permission gives: reads, writes too, or nothing. */
export function accessOf(permission: string): RepoAccess | null {
  if (WRITES.has(permission)) return "write";
  if (permission === "read" || permission === "triage") return "read";
  return null;
}

/** How long a person waits, at most, for the teams only comments name; and how soon they're asked after again where that wasn't enough, or failed. */
const COMMENT_TEAMS_WAIT_MS = 5_000;
const COMMENT_TEAMS_AGAIN_MS = 30_000;

/** `p`'s answer, or null once `ms` have passed. */
function within<T>(ms: number, p: Promise<T>): Promise<T | null> {
  let timer: ReturnType<typeof setTimeout>;
  const over = new Promise<null>((r) => (timer = setTimeout(r, ms, null)));
  return Promise.race([p, over]).finally(() => clearTimeout(timer));
}

/**
 * A guest's identity on one repo: someone with no GitHub account, whom the admin let in by name. What they may do is
 * the admin's word (the people file) and the repository's (`policy.guests`), and both are asked on every call and never
 * kept: a revoke, an end, or a repository that stops taking guests ends it at the next, in an open session too.
 * GitHub is asked nothing of them, since it can say nothing.
 */
export class GuestIdentity implements IdentitySource {
  constructor(
    private readonly args: {
      guest: { id: string; name: string };
      gh: () => GitHubClient;
      repo: string;
      /** The guest as let in now, or null: revoked, or their time is over. */
      find: (id: string) => Guest | null;
      /** Whether the repository takes guests, by the config its pages are served by now. */
      takesGuests: () => boolean;
      /** `PersonIdentity`'s: has the server's identity read again, from `gh` where GitHub refuses its token. */
      recover?: () => Promise<void>;
    },
  ) {}

  get github(): GitHubClient {
    return this.args.gh();
  }

  async get(): Promise<Identity> {
    const { guest, repo, find, takesGuests } = this.args;
    const now = find(guest.id);
    // One reason for all of it: which one it was is the admin's to know.
    if (!now || !takesGuests() || !now.repos.includes(repo.toLowerCase())) throw new NoAccess(`${guest.name} has no access to this repository as a guest`);
    return { mode: "github", login: null, guest: { id: now.id, name: now.name }, teams: new Set(), repoAccess: true, canWrite: false };
  }

  /**
   * What a write uses. The server's account writes it, and nothing else of a guest's ever asks GitHub anything, so it's here
   * that a token GitHub has stopped accepting is found, and replaced. Who they are is asked last, as it's what may have changed meanwhile.
   */
  async fresh(): Promise<Identity> {
    await this.get();
    try {
      await this.args.recover?.();
    } catch {
      // Why is the admin's to know, and in the server's log.
      throw new IdentityError("this server can't write to GitHub now, so nothing was saved; try again, or tell whoever invited you");
    }
    return this.get();
  }

  async access(): Promise<RepoAccess | null> {
    try {
      await this.get();
      return "read";
    } catch (err) {
      if (err instanceof NoAccess) return null;
      throw err;
    }
  }
}

/** A person's identity on one repo, as the server's account reads it from GitHub. */
export class PersonIdentity implements IdentitySource {
  private cached: { identity: Identity; expires: number } | null = null;

  constructor(
    private readonly args: {
      person: { userId: number; login: string };
      /** The server's client for the repo (its identity may be rebuilt, so asked each time). */
      gh: () => GitHubClient;
      repo: string;
      directory: TeamDirectory;
      /** The teams the repo names now. */
      named: () => Iterable<string>;
      /** The teams only comments name (`Identity.commentTeams`). */
      commented?: () => Iterable<string>;
      ttlMs: number;
      clock?: () => number;
      /**
       * After GitHub refuses the server's token (401): has the server's identity build itself
       * again from `gh`, as the login service does, and refuses an account that isn't the one
       * it proved. The identity is then read once more.
       */
      recover?: () => Promise<void>;
    },
  ) {}

  get github(): GitHubClient {
    return this.args.gh();
  }

  /** Cached for reads, until the oldest read it was built from is identity_cache_seconds old. */
  async get(): Promise<Identity> {
    const clock = this.args.clock ?? Date.now;
    if (this.cached && clock() < this.cached.expires) return this.cached.identity;
    return this.build(false);
  }

  /** Read now, past every cache: what writes use. */
  fresh(): Promise<Identity> {
    return this.build(true);
  }

  /** The person's access to the repo, read now: null for none. */
  async access(): Promise<RepoAccess | null> {
    try {
      return (await this.get()).canWrite ? "write" : "read";
    } catch (err) {
      if (err instanceof NoAccess) return null;
      throw err;
    }
  }

  private async build(fresh: boolean, recovered = false): Promise<Identity> {
    try {
      return await this.read(fresh);
    } catch (err) {
      this.cached = null;
      const e = err instanceof IdentityError ? err : failed(err, "the person's identity");
      if (!(e instanceof ServerTokenRejected) || recovered || !this.args.recover) throw e;
      try {
        await this.args.recover();
      } catch (why) {
        throw why instanceof IdentityError ? why : new IdentityError(`GitHub refused the server's token, and it couldn't be replaced: ${(why as Error)?.message ?? String(why)}`);
      }
      return this.build(true, true);
    }
  }

  /**
   * The identity from reads made now (and member lists within the window, unless `fresh`). One
   * whose oldest read is already past the window, after a slow answer, is read again; if even
   * that is too slow, it fails closed rather than act on what GitHub said too long ago.
   */
  private async read(fresh: boolean): Promise<Identity> {
    const { person, repo, directory } = this.args;
    const clock = this.args.clock ?? Date.now;
    const gh = this.args.gh();
    // When the reads below start: what the permission and the login are as old as.
    const at = clock();
    let login: string;
    try {
      login = (await gh.getUserById(person.userId)).login;
    } catch (err) {
      if (err instanceof GitHubError && err.status === 404) throw new NoAccess(`@${person.login}'s GitHub account is gone, so it has no access to ${repo}`);
      throw failed(err, `@${person.login}'s account`);
    }
    let permission: string;
    try {
      const answer = await gh.getUserPermissionFor(repo, login);
      // The login passed to someone else between the two reads: their access isn't this person's.
      if (answer.userId !== person.userId) throw new IdentityError(`@${login} changed hands while its access was read; try again`);
      permission = answer.permission;
    } catch (err) {
      if (err instanceof GitHubError && err.status === 404) permission = "none";
      else throw failed(err, `@${login}'s access to ${repo}`);
    }
    const access = accessOf(permission);
    if (!access) throw new NoAccess(`@${login} has no access to ${repo}`);
    const { teams, oldest } = await directory.teamsOf(person.userId, this.args.named(), fresh);
    // Asked apart: one that can't be read, or not soon, hides comments, and refuses nothing else: it
    // may take half of what's left of the window, never all. Never read past the cache for a write
    // either, or every edit would cost a request for each.
    const own = Math.min(at, oldest) + this.args.ttlMs;
    const asked = await within(Math.min(COMMENT_TEAMS_WAIT_MS, (own - clock()) / 2), (async () => directory.teamsOf(person.userId, this.args.commented?.() ?? [], false))().catch(() => null));
    const now = clock();
    // One list can pass the window while another is read.
    const commented = asked && asked.oldest + this.args.ttlMs > now ? asked : null;
    const expires = Math.min(own, commented ? commented.oldest + this.args.ttlMs : now + COMMENT_TEAMS_AGAIN_MS);
    if (expires <= now) {
      if (!fresh) return this.read(true);
      throw new IdentityError("GitHub took longer than identity_cache_seconds to answer, so access can't be checked; try again");
    }
    const identity: Identity = { mode: "github", login, userId: person.userId, teams, ...(commented?.teams.size ? { commentTeams: commented.teams } : {}), repoAccess: true, canWrite: access === "write" };
    this.cached = { identity, expires };
    return identity;
  }
}
