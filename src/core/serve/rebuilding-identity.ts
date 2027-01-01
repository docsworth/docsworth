import type { Identity } from "../acl.js";
import type { GitHubClient } from "../github.js";
import { IdentityError, TokenRejected } from "../identity.js";
import type { IdentitySource } from "../service.js";

// The login service runs for weeks, and keeps the token each repo's identity was built with, as
// `serve` does. When GitHub refuses that token outright (401: revoked, expired, or replaced by
// signing in again), this builds the identity again from the environment, which asks `gh` for
// a token again, at most once a minute. It never replaces a provider that answers, and a 403 or
// 404 (no access) isn't a reason to: that would let whichever account `gh` has active at the
// moment stand in for the one the repo proved. A rebuild that fails refuses, as before. With
// `sameAccount` (team mode, where the server's account opens every PR and the people's checks
// assume it), a rebuilt identity of another account is refused and never kept.

export const REBUILD_EVERY_MS = 60_000;

export class RebuildingIdentity implements IdentitySource {
  private lastBuild = Number.NEGATIVE_INFINITY;
  /** With `sameAccount`, the login of the first identity it gave: the only one a rebuild may be. */
  private account: string | null = null;

  constructor(
    private current: IdentitySource,
    private readonly build: () => IdentitySource,
    private readonly clock: () => number = Date.now,
    private readonly opts: { sameAccount?: boolean } = {},
  ) {}

  get github(): GitHubClient | null {
    return this.current.github;
  }

  /** `within`: as `IdentityProvider.get` takes it. */
  get(within?: number): Promise<Identity> {
    return this.ask((p) => p.get(within));
  }

  known(): Identity | null {
    return this.current.known?.() ?? null;
  }

  close(): void {
    this.current.close?.();
  }

  fresh(): Promise<Identity> {
    return this.ask((p) => p.fresh());
  }

  private async ask(call: (p: IdentitySource) => Promise<Identity>): Promise<Identity> {
    try {
      const who = await call(this.current);
      if (this.opts.sameAccount && this.account === null && who.login) this.account = who.login.toLowerCase();
      return who;
    } catch (err) {
      if (!(err instanceof TokenRejected) || this.clock() - this.lastBuild < REBUILD_EVERY_MS) throw err;
      this.lastBuild = this.clock();
      const next = this.build(); // may throw: no token to be had, say
      const who = await next.fresh().catch((why: unknown) => {
        next.close?.(); // it isn't kept, so it mustn't go on asking GitHub
        throw why;
      });
      // Another account is refused before it's kept: the old provider stays, and keeps refusing.
      if (this.account !== null && who.login?.toLowerCase() !== this.account) {
        next.close?.();
        throw new IdentityError(`gh now gives a token for ${who.login ? `@${who.login}` : "no account"}, not @${this.account}, the account this repo started as: sign gh in as @${this.account} again`);
      }
      this.current.close?.();
      this.current = next; // kept only once it answered
      return who;
    }
  }
}
