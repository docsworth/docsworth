import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import type { Identity } from "./acl.js";
import { IdentityError } from "./errors.js";
import type { Config } from "./config.js";
import { withoutGitRedirects } from "./git.js";
import { GitHubClient, GitHubError, parseSsoHeader } from "./github.js";
import { localFilePath, localIdentity } from "./local-identity.js";
import { tokenApi, urlForError } from "./url.js";
import { logToStderr } from "./printable.js";

export { IdentityError };

/** GitHub refused the token itself (401): revoked, expired, or replaced by a new login. */
export class TokenRejected extends IdentityError {}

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
 */
export class IdentityProvider {
  private cached: { identity: Identity; at: number } | null = null;
  /** policy.identity_cache_seconds: the window in which a removed member can still read. */
  private readonly ttlMs: number;

  constructor(
    private readonly config: Config,
    readonly github: GitHubClient | null,
    private readonly clock: () => number = Date.now,
    private readonly log: (msg: string) => void = logToStderr,
    /** Where the client's token came from, and the account it must be for. */
    private readonly source: { via: TokenVia | "given"; pin: AccountPin | null } = { via: "given", pin: null },
    /** Local mode: the folder, and the environment its person's local.yaml is found by. */
    private readonly local?: { root: string; env: NodeJS.ProcessEnv },
  ) {
    this.ttlMs = config.policy.identity_cache_seconds * 1000;
    if (config.github.repo && !github) {
      throw new IdentityError(
        `github.repo is ${config.github.repo}, so a GitHub token is required (set GITHUB_TOKEN or run \`gh auth login\`)`,
      );
    }
  }

  /** `root` is the knowledge repo's, whose git config may pin the account (`accountPin`). */
  static fromEnv(
    config: Config,
    env: NodeJS.ProcessEnv = process.env,
    clientOpts: ConstructorParameters<typeof GitHubClient>[1] = {},
    root?: string,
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
    );
  }

  /** Local mode: the person's own local.yaml, which gives their teams for this folder; null otherwise. */
  localFile(): string | null {
    return this.local ? localFilePath(this.local.env) : null;
  }

  /** Cached identity for reads. */
  async get(): Promise<Identity> {
    if (!this.github && !this.local) return LOCAL_IDENTITY;
    if (this.cached && this.clock() - this.cached.at < this.ttlMs) return this.cached.identity;
    return this.fresh();
  }

  /** Re-resolve from GitHub now (writes always do this). */
  async fresh(): Promise<Identity> {
    if (!this.github) {
      if (!this.local) return LOCAL_IDENTITY;
      // The local file read again: an edit to it applies from the next write, or the cache's end.
      this.cached = null;
      const identity = localIdentity(this.local.root, this.local.env);
      this.cached = { identity, at: this.clock() };
      return identity;
    }
    const repo = this.config.github.repo!;
    let login: string | null = null;
    try {
      // The account first, settled apart: whose token it is decides what a refusal says.
      const [userR, infoR] = await Promise.allSettled([this.github.getUser(), this.github.getRepo(repo)]);
      if (userR.status === "rejected") throw userR.reason;
      const user = userR.value;
      login = user.login;
      const pin = this.source.pin;
      if (pin && login.toLowerCase() !== pin.login.toLowerCase()) throw otherAccount(pin, login, this.source.via);
      if (infoR.status === "rejected") throw infoR.reason;
      const info = infoR.value;
      let teams: string[] = [];
      try {
        const mine = await this.github.listMyTeams();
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
      this.cached = { identity, at: this.clock() };
      return identity;
    } catch (err) {
      this.cached = null;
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
}
