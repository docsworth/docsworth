import type { Identity } from "../acl.js";
import type { Config } from "../config.js";
import { GitHubError, type GitHubClient, parseSsoHeader } from "../github.js";
import type { RepoHost, TeamRepo } from "../serve/repo-host.js";
import type { TeamServer } from "../serve/server.js";
import type { IdentitySource } from "../service.js";
import type { TeamConfig } from "../service/registry.js";
import { PrLedger } from "./ledger.js";
import { GuestIdentity, namedTeams, PersonIdentity, TeamDirectory } from "./identity.js";
import { type Guest, type PeopleStore, type Person, type Who, whoKey } from "./people.js";
import type { GuestRepo, RepoAccess } from "./routes.js";
import { type AccountProfile, type CommentLimit, type TeamWrites, teamWrites } from "./writes.js";

// What `docsworth service run` adds to each repo in team mode. The repo starts as today, proving
// the server's account; then it proves the account can read the org's teams (read:org) and reads
// every team the repo names once, so `service status` names any it can't list. Each person gets
// one identity per repo, shared by their sessions and by `/repos`, and each session the writes
// hook that credits them.

/** The hooks a started repo hands its sessions in team mode, and what the server asks of it. */
export interface TeamRepoParts {
  team: TeamRepo;
  /** For the sessions' loader: a config naming another repository or org is never loaded. */
  pin: { repo: string; org: string };
  personIdentity: (person: Person) => IdentitySource;
  teamWrites: (person: Person) => TeamWrites;
  /** After the sessions' loader exists: read:org, and every named team's members, read now. */
  prove(): Promise<void>;
}

/** The most teams that only comments name a repo asks GitHub about. Anyone with push access can write the comments branch, unreviewed, and each name costs a request. */
export const COMMENT_TEAMS_MAX = 50;

/** Why a repo can't serve people: no GitHub repo, or a server identity that isn't GitHub's. */
export class TeamRepoError extends Error {}

export function teamRepo(args: {
  config: Config;
  /** The server's identity on the repo, as `service run` proves it. */
  server: IdentitySource;
  who: Identity;
  /** The repo's state directory, where its PR ledger is kept. */
  stateDir: string;
  /** The repo as the sessions load it now. */
  loaded: () => Parameters<typeof namedTeams>;
  /** The teams its comments name, and the server's one count of comment writes. Not optional: without them teams' comments would be hidden and no one's writes counted, and nothing else would say so. */
  comments: { teams: () => Iterable<string>; limit: CommentLimit };
  /** A guest as the admin has let them in now: null once revoked, or their time is over. */
  guest: (id: string) => Guest | null;
  log?: (msg: string) => void;
  clock?: () => number;
}): TeamRepoParts {
  const { config, server, who } = args;
  const repo = config.github.repo;
  if (!repo || who.mode !== "github" || !who.login || !server.github) throw new TeamRepoError("team mode serves only a GitHub repository, as the server's account: set github.repo in .knowledge/config.yaml");
  const serverLogin = who.login;
  const gh = (): GitHubClient => {
    if (!server.github) throw new TeamRepoError("the server's GitHub client is gone");
    return server.github;
  };
  const ttlMs = config.policy.identity_cache_seconds * 1000;
  const directory = new TeamDirectory(gh, config.github.org, ttlMs, args.clock);
  const named = () => namedTeams(...args.loaded());
  let skipped = 0;
  // Those GitHub has listed since this server started come first, so names made up later can't push a
  // real team out; after a restart they can, and then its comments are hidden, as the log says. None
  // is ever a warning: a team since renamed would fail `service status` for good.
  const commented = () => {
    const known = named();
    const only = [...args.comments.teams()].filter((t) => !known.has(t));
    const over = Math.max(0, only.length - COMMENT_TEAMS_MAX);
    if (over && over !== skipped) args.log?.(`${repo}'s comments name ${only.length} teams that no page or policy does; only ${COMMENT_TEAMS_MAX} are looked up, so ${over} teams' comments are hidden from everyone`);
    skipped = over;
    // Not sorted but by that: anyone with push can name a million.
    return [...only.filter((t) => directory.listed(t)).sort(), ...only.filter((t) => !directory.listed(t))].slice(0, COMMENT_TEAMS_MAX);
  };
  const ledger = new PrLedger(args.stateDir);
  // How GitHub writes the account in the commits it makes: history credits the person instead.
  let profile: AccountProfile = {};
  // GitHub refused the server's token: the server's identity builds itself again from `gh`, as
  // the login service does (at most once a minute), and must still be the account it started as.
  const recover = async () => {
    const now = await server.fresh();
    if (now.mode !== "github" || now.login?.toLowerCase() !== serverLogin.toLowerCase())
      throw new TeamRepoError(`the server's GitHub token is now ${now.login ? `@${now.login}'s` : "no account's"}, not @${serverLogin}'s, the account this repo started as: sign gh in as @${serverLogin} again`);
  };
  const recoverForGuest = () =>
    recover().catch((err: unknown) => {
      args.log?.(`a guest's comment wasn't written: ${(err as Error)?.message ?? String(err)}`);
      throw err;
    });
  // One identity per person: their sessions and their `/repos` share its cache.
  const people = new Map<string, PersonIdentity | GuestIdentity>();
  // By the config the pages are served by now, so a merged change counts as soon as it's in the server's checkout.
  const takesGuests = () => args.loaded()[0].config.policy.guests === "internal";
  const identityOf = (p: Who) => {
    let id = people.get(whoKey(p));
    if (!id)
      people.set(
        whoKey(p),
        (id = p.guest
          ? new GuestIdentity({ guest: p.guest, gh, repo, find: args.guest, takesGuests, recover: recoverForGuest })
          : new PersonIdentity({ person: p, gh, repo, directory, named, commented, ttlMs, clock: args.clock, recover })),
      );
    return id;
  };
  const team: TeamRepo = {
    repo,
    takesGuests,
    access: (p) => identityOf(p).access(),
    warnings: () => directory.warnings(named()),
    user: async (login) => {
      try {
        const u = await gh().getUserByLogin(login);
        return u.type === "User" ? { id: u.id, login: u.login } : null;
      } catch (err) {
        if (err instanceof GitHubError && err.status === 404) return null;
        throw err;
      }
    },
  };
  return {
    team,
    pin: { repo, org: config.github.org },
    personIdentity: identityOf,
    teamWrites: (person) => teamWrites({ person, ledger, gh, serverLogin, serverProfile: () => profile, serverCanWrite: who.canWrite, comments: args.comments.limit }),
    async prove() {
      try {
        await gh().listOrgTeams(config.github.org);
      } catch (err) {
        if (err instanceof GitHubError && err.status === 403 && !err.rateLimited && !parseSsoHeader(err.headers?.get("x-github-sso") ?? null).required)
          throw new TeamRepoError(`the server's account (${serverLogin}) can't read @${config.github.org}'s teams: its token needs read:org, or every person's team pages would be hidden`);
        throw err;
      }
      profile = (await gh().getUser()) as AccountProfile;
      // Every named team's list, read now: the server's own id matters nothing here.
      await directory.teamsOf(0, named(), true);
    },
  };
}

/** The server's side of team mode: people, and each repo's answers about them. */
export function teamServer(args: { config: TeamConfig; people: PeopleStore; hosts: readonly RepoHost[] }): TeamServer {
  const byName = new Map(args.hosts.map((h) => [h.name, h]));
  /** The repo's team hooks once it has started; null while it isn't (nothing can be confirmed). */
  const started = async (h: RepoHost): Promise<TeamRepo | null> => {
    const r = await h.ready();
    return "unavailable" in r ? null : (r.team ?? null);
  };
  return {
    config: args.config,
    people: args.people,
    access: async (who, name): Promise<RepoAccess | null> => {
      const host = byName.get(name);
      const team = host ? await started(host) : null;
      return team ? team.access(who) : null;
    },
    guestRepos: async () => {
      const out: GuestRepo[] = [];
      for (const h of args.hosts) {
        const team = await started(h);
        out.push(team ? { name: h.name, repo: team.repo, takes: team.takesGuests() } : { name: h.name, repo: null, takes: null });
      }
      return out;
    },
    user: async (login) => {
      for (const h of args.hosts) {
        const team = await started(h);
        if (team) return team.user(login);
      }
      throw new Error("no repository has started, so GitHub can't be asked who that is");
    },
  };
}
