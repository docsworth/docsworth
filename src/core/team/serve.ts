import type { Identity } from "../acl.js";
import type { Config } from "../config.js";
import { GitHubError, type GitHubClient, parseSsoHeader } from "../github.js";
import type { RepoHost, TeamRepo } from "../serve/repo-host.js";
import type { TeamServer } from "../serve/server.js";
import type { IdentitySource } from "../service.js";
import type { TeamConfig } from "../service/registry.js";
import { PrLedger } from "./ledger.js";
import { namedTeams, PersonIdentity, TeamDirectory } from "./identity.js";
import type { PeopleStore, Person } from "./people.js";
import type { RepoAccess } from "./routes.js";
import { type TeamWrites, teamWrites } from "./writes.js";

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
  const ledger = new PrLedger(args.stateDir);
  // GitHub refused the server's token: the server's identity builds itself again from `gh`, as
  // the login service does (at most once a minute), and must still be the account it started as.
  const recover = async () => {
    const now = await server.fresh();
    if (now.mode !== "github" || now.login?.toLowerCase() !== serverLogin.toLowerCase())
      throw new TeamRepoError(`the server's GitHub token is now ${now.login ? `@${now.login}'s` : "no account's"}, not @${serverLogin}'s, the account this repo started as: sign gh in as @${serverLogin} again`);
  };
  // One identity per person: their sessions and their `/repos` share its cache.
  const people = new Map<number, PersonIdentity>();
  const identityOf = (p: { userId: number; login: string }) => {
    let id = people.get(p.userId);
    if (!id) people.set(p.userId, (id = new PersonIdentity({ person: p, gh, repo, directory, named, ttlMs, clock: args.clock, recover })));
    return id;
  };
  const team: TeamRepo = {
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
    teamWrites: (person) => teamWrites({ person, ledger, gh, serverLogin, serverCanWrite: who.canWrite }),
    async prove() {
      try {
        await gh().listOrgTeams(config.github.org);
      } catch (err) {
        if (err instanceof GitHubError && err.status === 403 && !err.rateLimited && !parseSsoHeader(err.headers?.get("x-github-sso") ?? null).required)
          throw new TeamRepoError(`the server's account (${serverLogin}) can't read @${config.github.org}'s teams: its token needs read:org, or every person's team pages would be hidden`);
        throw err;
      }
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
    user: async (login) => {
      for (const h of args.hosts) {
        const team = await started(h);
        if (team) return team.user(login);
      }
      throw new Error("no repository has started, so GitHub can't be asked who that is");
    },
  };
}
