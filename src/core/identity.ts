import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import type { Identity } from "./acl.js";
import { IdentityError } from "./errors.js";
import { type Config, loadConfig } from "./config.js";
import { CONFIRMED_DAYS, ConfirmedNote } from "./confirmed-note.js";
import { withoutGitRedirects } from "./git.js";
import { GitHubClient, GitHubError, parseSsoHeader } from "./github.js";
import { localFilePath, localIdentity } from "./local-identity.js";
import { tokenApi, urlForError } from "./url.js";
import { logToStderr } from "./printable.js";

export { IdentityError };

/** GitHub refused the token itself (401): revoked, expired, or replaced by a new login. */
export class TokenRejected extends IdentityError {}

/** GitHub gave no answer, or a 5xx: it said neither yes nor no. */
export class GitHubUnreachable extends IdentityError {}
const unreachable = (err: unknown): boolean => err instanceof GitHubError && (err.status === 0 || err.status >= 500);
/** Whether GitHub refused the caller: not a rate limit, nor an answer that isn't GitHub's, which say nothing of them. */
const saidNo = (err: unknown): boolean => err instanceof IdentityError || (err instanceof GitHubError && !err.rateLimited && [401, 403, 404].includes(err.status));

/** While a fallback is there to take over, how long a start, a call or a write waits for GitHub; and how often it's asked again. */
export const ASK_WITHIN_MS = 10_000;
export const ASK_AGAIN_MS = 30_000;

/**
 * A GitHub login: letters, digits and hyphens, and an Enterprise Managed User's underscore
 * before its enterprise's shortcode (`alice_acme`). Above all, it starts with a letter or digit,
 * so gh can't read it as a flag.
 */
export const GITHUB_LOGIN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,99}$/;

/** The GitHub account a knowledge repo is pinned to, and where that was said. */
export interface AccountPin {
  login: string;
  from: "DOCSWORTH_GITHUB_USER" | "git config docsworth.githubUser";
}

/**
 * The account to act as, when `gh` holds several: DOCSWORTH_GITHUB_USER, else `git config
 * docsworth.githubUser` read in the knowledge repo (its own config, then the user's, as git
 * reads them; a commit can't set either), or the user's alone without one. Unpinned, it's gh's
 * active account, which any other tool can switch.
 */
export function accountPin(env: NodeJS.ProcessEnv = process.env, root?: string): AccountPin | null {
  let pin: AccountPin | null = null;
  const fromEnv = env.DOCSWORTH_GITHUB_USER?.trim();
  if (fromEnv) pin = { login: fromEnv, from: "DOCSWORTH_GITHUB_USER" };
  else {
    // The repo's config, then the user's; with no repo yet (init, before it makes one), the
    // user's alone. Without HOME or GIT_CONFIG_GLOBAL there's no user config, as git reads it
    // in a repo too: `--global` would fail on it, so it isn't asked. Without a parent's GIT_DIR
    // and the like, which would send git elsewhere.
    const where = root && existsSync(root) ? ["-C", root, "config"] : env.HOME || env.GIT_CONFIG_GLOBAL ? ["config", "--global"] : null;
    if (!where) return null;
    const git = spawnSync("git", [...where, "--get", "docsworth.githubUser"], { encoding: "utf8", timeout: 5000, env: withoutGitRedirects(env) });
    const noGit = (git.error as NodeJS.ErrnoException | undefined)?.code === "ENOENT";
    // 1 is git's "not set". Anything else (a config git can't parse, a timeout) may hide a pin,
    // and dropping it would act as another account: refuse instead.
    if (!noGit && git.status !== 0 && git.status !== 1) {
      const why = git.error?.message ?? (git.stderr.trim().split("\n")[0] || `git exited ${git.status ?? `on ${git.signal}`}`);
      throw new IdentityError(`couldn't read git config docsworth.githubUser${where[0] === "-C" ? ` in ${root}` : ""}: ${why}`);
    }
    const login = git.status === 0 ? git.stdout.trim() : "";
    if (login) pin = { login, from: "git config docsworth.githubUser" };
  }
  // Checked before it reaches gh's command line, where `--help` would be read as a flag.
  if (pin && !GITHUB_LOGIN.test(pin.login)) throw new IdentityError(`${pin.from} is ${JSON.stringify(pin.login)}, which isn't a GitHub login`);
  return pin;
}

/** Where a token came from: the environment, gh's active account, or gh's pinned account. */
export type TokenVia = "env" | "gh" | "gh-pinned";

export interface ResolvedToken {
  token: string;
  via: TokenVia;
  pin: AccountPin | null;
}

/**
 * GITHUB_TOKEN → GH_TOKEN → `gh auth token`, so the 5-minute quickstart needs no setup. With a
 * pin, gh gives that account's token (`--user`), or the pin is refused, naming the account.
 */
export function resolveTokenFrom(env: NodeJS.ProcessEnv = process.env, root?: string): ResolvedToken | null {
  const fromEnv = env.GITHUB_TOKEN || env.GH_TOKEN;
  if (fromEnv) return { token: fromEnv.trim(), via: "env", pin: accountPin(env, root) };
  if (env.DOCSWORTH_NO_GH_CLI) return null;
  const pin = accountPin(env, root);
  const gh = spawnSync("gh", pin ? ["auth", "token", "--user", pin.login] : ["auth", "token"], { encoding: "utf8", timeout: 5000, env });
  const token = gh.status === 0 ? gh.stdout.trim() : "";
  if (token) return { token, via: pin ? "gh-pinned" : "gh", pin };
  if (!pin) return null;
  const said = gh.error ? gh.error.message : gh.stderr.trim().split("\n")[0];
  throw new IdentityError(
    `this repo uses the GitHub account ${pin.login} (${pin.from}), but gh has no token for it${said ? ` (gh said: ${said})` : ""}: sign in to it with \`gh auth login\`, or set GITHUB_TOKEN to its token`,
  );
}

/** The token alone: see resolveTokenFrom. */
export function resolveToken(env: NodeJS.ProcessEnv = process.env, root?: string): string | null {
  return resolveTokenFrom(env, root)?.token ?? null;
}

function otherAccount(pin: AccountPin, login: string, via: TokenVia | "given"): IdentityError {
  return new IdentityError(
    `this repo uses the GitHub account ${pin.login} (${pin.from}), but the token${via === "env" ? " in GITHUB_TOKEN or GH_TOKEN" : ""} is ${login}'s: set it to ${pin.login}'s token, or unset it`,
  );
}

/**
 * For commands that use a token without resolving an identity (lint, init, sources): a token
 * from the environment must be the pinned account's, so GitHub is asked whose it is. gh's token
 * for a pin is that account's already, and an unpinned token has nothing to match.
 */
export async function checkTokenAccount(found: ResolvedToken | null, client: () => GitHubClient): Promise<void> {
  if (!found?.pin || found.via !== "env") return;
  const { login } = await client().getUser();
  if (login.toLowerCase() !== found.pin.login.toLowerCase()) throw otherAccount(found.pin, login, found.via);
}

export const LOCAL_IDENTITY: Identity = { mode: "local", login: null, teams: new Set(), repoAccess: true, canWrite: false };

/**
 * GitHub App installation tokens (`ghs_`) act for an app, not a person, so they can't
 * carry anyone's team ACLs or attribute an audit event. Personal tokens (classic or
 * fine-grained), OAuth tokens (`gh auth token`) and GitHub App *user* tokens are fine.
 */
export function refuseInstallationToken(token: string): void {
  if (token.startsWith("ghs_"))
    throw new IdentityError("this is a GitHub App installation token, which acts for no person; use your own token (`gh auth token`, a personal access token, or a GitHub App user token)");
}

/**
 * Resolves and caches the caller's identity.
 *
 *  - github.repo set + token: identity from GitHub, cached for 5 minutes. Failure is
 *    fatal (fail closed): a silent fallback would hide that ACLs are not being checked.
 *  - github.repo set, no token: refuse. GitHub is the ACL authority for this repo.
 *  - no github.repo: local-only repo; filesystem access is the authority. Built with the
 *    folder (`local`, as `fromEnv` builds it), the caller is the local person: the name and
 *    teams their own local.yaml gives this folder, and they can write to it. Built without
 *    one, `LOCAL_IDENTITY`: `internal` pages only, no writes.
 *
 * GitHub not answering is a failure too, but for one case, for reads alone (`get`): a server for
 * one person (`offline`), whose team chose it (`policy.github_unreachable: internal`), and a note
 * that GitHub confirmed this token here within CONFIRMED_DAYS and hasn't said no since. They're then
 * a reader on no team, marked `unconfirmed`, until GitHub, asked every ASK_AGAIN_MS, says yes or no.
 */
export class IdentityProvider {
  private cached: { identity: Identity; at: number } | null = null;
  /** policy.identity_cache_seconds: the window in which a removed member can still read. */
  private readonly ttlMs: number;
  /** GitHub can't be reached: who the caller is taken for meanwhile. */
  private lost: Identity | null = null;
  private again: NodeJS.Timeout | null = null;
  private closed = false;
  /** GitHub's answers so far: one that comes late, to a question asked before them, doesn't undo them. */
  private readonly said = { yes: 0, no: 0 };

  constructor(
    private readonly config: Config,
    readonly github: GitHubClient | null,
    private readonly clock: () => number = Date.now,
    private readonly log: (msg: string) => void = logToStderr,
    /** Where the client's token came from, and the account it must be for. */
    private readonly source: { via: TokenVia | "given"; pin: AccountPin | null } = { via: "given", pin: null },
    /** Local mode: the folder, and the environment its person's local.yaml is found by. */
    private readonly local?: { root: string; env: NodeJS.ProcessEnv },
    /** GitHub mode: that GitHub confirmed this token here, kept across starts. */
    private readonly note?: ConfirmedNote,
    /** The folder whose policy says whether reads go on while GitHub can't be reached; without it, they never do. */
    private readonly offline?: { root: string },
  ) {
    this.ttlMs = config.policy.identity_cache_seconds * 1000;
    if (config.github.repo && !github) {
      throw new IdentityError(
        `github.repo is ${config.github.repo}, so a GitHub token is required (set GITHUB_TOKEN or run \`gh auth login\`)`,
      );
    }
  }

  /**
   * `root` is the knowledge repo's, whose git config may pin the account (`accountPin`). `offline`:
   * for a server that answers one person from their own clone, never a team's.
   */
  static fromEnv(
    config: Config,
    env: NodeJS.ProcessEnv = process.env,
    clientOpts: ConstructorParameters<typeof GitHubClient>[1] = {},
    root?: string,
    opts: { offline?: boolean } = {},
  ): IdentityProvider {
    // Before the token: on GitHub Enterprise, this is the setting to fix first.
    const baseUrl = tokenApi(config.github.api_url, env);
    if (config.github.repo && !baseUrl)
      throw new IdentityError(
        `the config's github.api_url, ${urlForError(config.github.api_url!)}, isn't github.com's API, and Docsworth sends your token only there or to DOCSWORTH_GITHUB_API_URL, so a checked-out branch can't choose where it goes: on GitHub Enterprise, set DOCSWORTH_GITHUB_API_URL to the config's github.api_url`,
      );
    const found = config.github.repo ? resolveTokenFrom(env, root) : null;
    if (found) refuseInstallationToken(found.token);
    return new IdentityProvider(
      config,
      found ? new GitHubClient(found.token, { baseUrl: baseUrl!, ...clientOpts }) : null,
      undefined,
      undefined,
      found ?? undefined,
      !config.github.repo && root ? { root, env } : undefined,
      found && root ? new ConfirmedNote(root, { api: baseUrl!, repo: config.github.repo!, token: found.token }) : undefined,
      found && root && opts.offline ? { root } : undefined,
    );
  }

  /** Local mode: the person's own local.yaml, which gives their teams for this folder; null otherwise. */
  localFile(): string | null {
    return this.local ? localFilePath(this.local.env) : null;
  }

  /**
   * Cached identity for reads, and for a server's start; `within` as `fresh` takes it. While GitHub
   * can't be reached, an unconfirmed one where that's allowed: only the call that finds it out waits.
   */
  async get(within?: number): Promise<Identity> {
    if (!this.github && !this.local) return LOCAL_IDENTITY;
    if (this.cached && this.clock() - this.cached.at < this.ttlMs) return this.cached.identity;
    const already = this.unconfirmed();
    if (already) return already;
    try {
      return await this.fresh(within);
    } catch (err) {
      const who = err instanceof GitHubUnreachable ? this.unconfirmed() : null;
      if (who) return who;
      throw err;
    }
  }

  /** The caller as last settled, asking nothing: null before that, and after a no. */
  known(): Identity | null {
    return this.unconfirmed() ?? this.cached?.identity ?? null;
  }

  /** The server is done with it: GitHub isn't asked again on its own. */
  close(): void {
    this.closed = true;
    if (this.again) clearTimeout(this.again);
    this.again = null;
  }

  /** Who the caller is taken for while GitHub can't be reached, if that's still allowed now: another process may have been told no. */
  private unconfirmed(): Identity | null {
    return this.lost && this.fallback() !== null ? this.lost : null;
  }

  /**
   * Who may be answered while GitHub can't be reached; null for no one. Read from disk each time, as the
   * policy is for every call: a team that turns it off, or a no another process was given, applies at once.
   */
  private fallback(): string | null {
    const login = this.noted();
    return login !== null && this.allowed() ? login : null;
  }

  /** Who the note says this token is, if a pinned account doesn't say otherwise. */
  private noted(): string | null {
    const login = this.offline ? (this.note?.login(this.clock()) ?? null) : null;
    const pin = this.source.pin?.login.toLowerCase();
    return login !== null && pin !== undefined && pin !== login.toLowerCase() ? null : login;
  }

  /** Whether the config as it is now allows it, for the repository GitHub was asked about. */
  private allowed(): boolean {
    try {
      const now = loadConfig(this.offline!.root);
      return now.policy.github_unreachable === "internal" && now.github.repo?.toLowerCase() === this.config.github.repo?.toLowerCase();
    } catch {
      return false; // a config that no longer parses allows nothing
    }
  }

  /** GitHub said no: nothing is answered from now on, here or by any other server of this token, until it says yes to a later question. */
  private refused(): void {
    this.said.no++;
    this.cached = null;
    this.lost = null;
    this.note?.forget(this.clock());
  }

  /** GitHub gave no answer: reads go on where they may, and it's asked again until it does. */
  private lose(): void {
    const login = this.fallback();
    if (login === null) {
      this.lost = null;
      return;
    }
    if (!this.lost) this.log(`GitHub can't be reached: answering internal pages only, read-only, until it confirms @${login} again`);
    this.lost ??= { mode: "github", login, teams: new Set(), repoAccess: true, canWrite: false, unconfirmed: { since: new Date(this.clock()).toISOString() } };
    if (this.again || this.closed) return;
    this.again = setTimeout(() => {
      this.again = null;
      if (this.lost) void this.fresh().catch(() => {});
    }, ASK_AGAIN_MS);
    this.again.unref();
  }

  /**
   * Re-resolve from GitHub now (writes always do this), giving up after `within` ms in all, if given;
   * sooner where reads can go on without it. Never unconfirmed: GitHub not answering is a failure here.
   */
  async fresh(within?: number): Promise<Identity> {
    if (!this.github) {
      if (!this.local) return LOCAL_IDENTITY;
      // The local file read again: an edit to it applies from the next write, or the cache's end.
      this.cached = null;
      const identity = localIdentity(this.local.root, this.local.env);
      this.cached = { identity, at: this.clock() };
      return identity;
    }
    const wait = this.fallback() === null ? within : Math.min(within ?? Infinity, ASK_WITHIN_MS);
    const github = wait === undefined ? this.github : this.github.within(wait);
    const repo = this.config.github.repo!;
    const asked = { ...this.said, at: this.clock() };
    let login: string | null = null;
    let heard = false;
    try {
      // A no applies the moment it's heard: the other may be a while yet, and reads could go on meanwhile.
      const heed = <T>(p: Promise<T>): Promise<T> =>
        p.catch((err: unknown) => {
          if (saidNo(err) && !heard) {
            heard = true;
            this.refused();
          }
          throw err;
        });
      // The account first, settled apart: whose token it is decides what a refusal says.
      const [userR, infoR] = await Promise.allSettled([heed(github.getUser()), heed(github.getRepo(repo))]);
      if (userR.status === "rejected") {
        // One no is enough: an outage of the other, its rate limit or its garbled answer mustn't hide it.
        const failed = infoR.status === "rejected" ? [userR.reason, infoR.reason] : [userR.reason];
        throw failed.find(saidNo) ?? failed.find((e) => !unreachable(e)) ?? failed[0];
      }
      const user = userR.value;
      login = user.login;
      const pin = this.source.pin;
      if (pin && login.toLowerCase() !== pin.login.toLowerCase()) throw otherAccount(pin, login, this.source.via);
      if (infoR.status === "rejected") throw infoR.reason;
      const info = infoR.value;
      let teams: string[] = [];
      try {
        const mine = await github.listMyTeams();
        teams = mine.teams.filter((t) => t.organization.login.toLowerCase() === this.config.github.org).map((t) => t.slug.toLowerCase());
        const org = this.config.github.org;
        // GitHub leaves out teams of orgs whose SSO this token isn't authorized for. Say so
        // only when that is the configured org (known when it owns the repo).
        const ownerIsOrg = info.owner?.login.toLowerCase() === org;
        if (mine.ssoWithheldOrgIds.length && (!ownerIsOrg || mine.ssoWithheldOrgIds.includes(String(info.owner!.id))))
          this.log(
            ownerIsOrg
              ? `this token isn't authorized for ${org}'s SAML SSO, so GitHub withheld its teams; team-ACL pages stay hidden until you authorize it`
              : `GitHub withheld teams of org id(s) ${mine.ssoWithheldOrgIds.join(", ")} (SAML SSO not authorized for this token); if one is ${org}, team-ACL pages stay hidden`,
          );
      } catch (err) {
        // A rate limit isn't a missing scope: an identity with no teams would hide team
        // pages for the whole cache window and blame the token.
        if (!(err instanceof GitHubError) || err.status !== 403 || err.rateLimited) throw err;
        // SSO first: a 403 that carries `x-github-sso: required` isn't a missing scope.
        // Rethrown, it fails closed below with the authorization link.
        if (parseSsoHeader(err.headers?.get("x-github-sso") ?? null).required) throw err;
        this.log("token lacks read:org; team-ACL pages will stay hidden");
      }
      const identity: Identity = {
        mode: "github",
        login: user.login,
        ...(Number.isInteger(user.id) ? { accountId: user.id } : {}),
        teams: new Set(teams),
        repoAccess: true,
        canWrite: Boolean(info.permissions?.push),
      };
      // Unless it said no meanwhile, which is newer.
      if (asked.no === this.said.no) {
        this.said.yes++;
        this.cached = { identity, at: this.clock() };
        if (this.lost) this.log(`GitHub confirmed @${login}: answering in full again`);
        this.lost = null;
        this.note?.keep(login, asked.at);
      }
      return identity;
    } catch (err) {
      if (saidNo(err)) {
        if (!heard) this.refused();
      } else if (asked.yes === this.said.yes && asked.no === this.said.no) {
        // (An answer that came meanwhile is newer than this failure, which then changes nothing.)
        this.cached = null;
        if (unreachable(err)) this.lose();
        else this.lost = null;
      }
      if (unreachable(err)) throw new GitHubUnreachable(`could not resolve identity from GitHub: ${(err as Error).message}${this.meanwhile()}`);
      if (err instanceof IdentityError) throw err;
      const sso = err instanceof GitHubError ? parseSsoHeader(err.headers?.get("x-github-sso") ?? null) : null;
      if (sso?.required)
        throw new IdentityError(
          `this token isn't authorized for ${this.config.github.org}'s SAML single sign-on${sso.url ? `; authorize it at ${sso.url} (the link expires in an hour)` : ""}, or use a fine-grained or GitHub App token`,
        );
      // A rate limit is a 403 too, and isn't "no access": say what it is and when it lifts.
      if (err instanceof GitHubError && err.rateLimited)
        throw new IdentityError(`GitHub's rate limit for this token is reached${err.retryAfter !== null ? `; it lifts in ${Math.ceil(err.retryAfter / 60)} min` : ""}, so access can't be checked until then`);
      if (err instanceof GitHubError && err.status === 403 && /not accessible by integration/i.test(err.message) && err.path === "/user")
        throw new IdentityError("this token can't identify a person (GitHub App installation token?); use your own token");
      if (err instanceof GitHubError && (err.status === 404 || err.status === 403)) {
        // gh's active account may be another tool's choice: say whose it is, and how to pin one.
        const gh = this.source.via === "gh" && login ? `; it's ${login}'s, gh's active account: to use another account for this repo, run \`git config docsworth.githubUser <login>\` in it` : "";
        throw new IdentityError(`no access to ${repo} with this token (GitHub said ${err.status})${gh}`);
      }
      if (err instanceof GitHubError && err.status === 401) throw new TokenRejected("GitHub rejected the token (401)");
      throw new IdentityError(`could not resolve identity from GitHub: ${(err as Error).message}`);
    }
  }

  /** What's left while GitHub can't be reached, after why: nothing to say where nothing could be. */
  private meanwhile(): string {
    if (!this.offline) return "";
    const [noted, allowed] = [this.noted() !== null, this.allowed()];
    if (noted && allowed) return "; until it answers, internal pages can still be read, and nothing can be changed";
    if (allowed) return `; the policy allows internal pages meanwhile, but only to someone GitHub has confirmed on this machine, with this token, in the last ${CONFIRMED_DAYS} days`;
    return noted ? "; a team can have its internal pages answered meanwhile, read-only, with policy.github_unreachable in .knowledge/config.yaml" : "";
  }
}
