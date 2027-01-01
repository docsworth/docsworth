import { basename } from "node:path";
import type { Identity } from "../acl.js";
import type { AuditLog } from "../audit-log.js";
import type { Who } from "../team/people.js";
import type { RepoAccess } from "../team/routes.js";
import { SessionTable, type SessionOptions } from "./sessions.js";

// A knowledge repo the server answers for, at /r/<name>/mcp. `docsworth serve <dir>` has one,
// proven before it listens (fixedRepo). The login service has every registered repo, each
// started on its own and tried again until it starts (ManagedRepo): a service starts at login,
// often before the network, and one repo's trouble with its GitHub account mustn't stop the
// others. Each repo has its own identity, audit log and sessions: nothing is shared between
// them but the listener and the token.

/** A repo's name, as it appears in paths: needs no encoding, and can't hold a `#` or `?`. */
export const REPO_NAME = /^[a-z0-9][a-z0-9-]{0,39}$/;

/** The name a directory gets: its own name, lowercased, each run of other characters a hyphen. */
export function repoName(dir: string): string {
  const name = basename(dir)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+/, "")
    .slice(0, 40)
    .replace(/-+$/, "");
  return name || "repo";
}

/** Team mode: what a started repo answers about people, from GitHub, as the server's account. */
export interface TeamRepo {
  /** The repository on GitHub, `owner/name`: what a guest is let into, since the registry's name for it can be given to another. */
  readonly repo: string;
  /** Whether it lets in people with no GitHub account (`policy.guests`), as its config is now. */
  takesGuests(): boolean;
  /** A person's access to the repo, as their identity has it; null for none. */
  access(who: Who): Promise<RepoAccess | null>;
  /** The teams the repo names that the server's account can't list. */
  warnings(): string[];
  /** GitHub's user for a login: its id and current login; null for none, or an organization. */
  user(login: string): Promise<{ id: number; login: string } | null>;
}

/** A repo that has started: its sessions, the identity it proved, its audit log, and in team mode its people's. */
export interface Started {
  sessions: SessionTable;
  who: Identity;
  audit: AuditLog | null;
  /** The caller as last settled, asking nothing: whether GitHub can be reached. */
  known?: () => Identity | null;
  /** Its config names an audit collector, and there's no Docsworth pro here to send to it. */
  noCollector?: boolean;
  team?: TeamRepo;
}

export type RepoState = "starting" | "ready" | "unavailable";

/** What `/repos` says of a repo. */
export interface RepoInfo {
  name: string;
  state: RepoState;
  mode?: Identity["mode"];
  login?: string | null;
  reason?: string;
  /** Team mode, for the admin only: teams the server's account can't list, whose pages no one sees. */
  warnings?: string[];
  /** "off": its config names an audit collector, which nothing is sent to without Docsworth pro. */
  collector?: "off";
  /** GitHub can't be reached, so only internal pages are answered, read-only (`policy.github_unreachable`). */
  github?: "unreachable";
}

export interface RepoHost {
  readonly name: string;
  info(): RepoInfo;
  /** The started repo, or why it isn't. A ManagedRepo may first try to start it again. */
  ready(): Promise<Started | { unavailable: string }>;
  /** The started repo now, without waiting or trying. */
  started(): Started | null;
  /** Called once the server listens. */
  begin?(): void;
  close(): Promise<void>;
}

const infoOf = (name: string, s: Started): RepoInfo => {
  const warnings = s.team?.warnings() ?? [];
  return { name, state: "ready", mode: s.who.mode, login: s.who.login, ...(warnings.length ? { warnings } : {}), ...(s.noCollector ? { collector: "off" as const } : {}), ...(s.known?.()?.unconfirmed ? { github: "unreachable" as const } : {}) };
};

/**
 * `docsworth serve <dir>`'s one repo, whose identity the CLI proved before listening (it fails
 * closed at start). Stopping it closes its sessions; the CLI records server_stop itself.
 */
export function fixedRepo(name: string, opts: SessionOptions): RepoHost {
  const started: Started = { sessions: new SessionTable(opts), who: opts.who, known: () => opts.identity.known?.() ?? null, audit: opts.audit };
  return {
    name,
    info: () => infoOf(name, started),
    ready: async () => started,
    started: () => started,
    close: () => started.sessions.close(),
  };
}

/** A started repo the service can stop: its sessions closed, server_stop recorded and flushed. */
export type Stoppable = Started & { stop(): Promise<void> };

export const RETRY_FIRST_MS = 15_000;
export const RETRY_MAX_MS = 600_000;

export interface ManagedOptions {
  /** Starts the repo: its config, its identity proven, server_start recorded, its sessions. Throws why not. */
  start: () => Promise<Stoppable>;
  log?: (msg: string) => void;
  clock?: () => number;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (t: unknown) => void;
}

/**
 * One of the service's repos. It starts when the server listens; if that fails it is
 * unavailable, with the reason, and tried again after 15 s, then 30 s, doubling to 10 min. A
 * request for it, or for `/repos`, tries it at once when its last try is 15 s old or more, and
 * waits for that try. Tries never overlap: every caller waits for the one in flight.
 */
export class ManagedRepo implements RepoHost {
  private state: RepoState = "starting";
  private live: Stoppable | null = null;
  private reason = "";
  private attempt: Promise<void> | null = null;
  private lastTry = Number.NEGATIVE_INFINITY;
  private delay = RETRY_FIRST_MS;
  private timer: unknown = null;
  private closed = false;
  /** One stop, however many ask: a second signal waits for the first's audit. */
  private closing: Promise<void> | null = null;
  private readonly clock: () => number;
  private readonly setTimer: (fn: () => void, ms: number) => unknown;
  private readonly clearTimer: (t: unknown) => void;

  constructor(
    readonly name: string,
    private readonly o: ManagedOptions,
  ) {
    this.clock = o.clock ?? Date.now;
    this.setTimer =
      o.setTimer ??
      ((fn, ms) => {
        const t = setTimeout(fn, ms);
        t.unref();
        return t;
      });
    this.clearTimer = o.clearTimer ?? ((t) => clearTimeout(t as NodeJS.Timeout));
  }

  info(): RepoInfo {
    if (this.live) return infoOf(this.name, this.live);
    return this.state === "unavailable" ? { name: this.name, state: "unavailable", reason: this.reason } : { name: this.name, state: this.state };
  }

  started(): Started | null {
    return this.live;
  }

  begin(): void {
    void this.tryStart();
  }

  async ready(): Promise<Started | { unavailable: string }> {
    if (this.live) return this.live;
    if (this.attempt) await this.attempt;
    else if (!this.closed && this.clock() - this.lastTry >= RETRY_FIRST_MS) await this.tryStart();
    if (this.live) return this.live;
    return { unavailable: this.closed ? "the server is stopping" : this.state === "starting" ? "it is starting" : this.reason };
  }

  private tryStart(): Promise<void> {
    if (this.attempt) return this.attempt;
    if (this.closed || this.live) return Promise.resolve();
    if (this.timer !== null) this.clearTimer(this.timer);
    this.timer = null;
    this.lastTry = this.clock();
    this.attempt = (async () => {
      try {
        const s = await this.o.start();
        if (this.closed) {
          // The server stopped while this repo started: stop it again rather than keep it.
          await s.stop().catch((err: unknown) => this.o.log?.(`${this.name}: couldn't stop: ${(err as Error).message}`));
          return;
        }
        this.live = s;
        this.state = "ready";
        this.reason = "";
        this.delay = RETRY_FIRST_MS;
        this.o.log?.(`${this.name}: ready (${s.who.mode}${s.who.login ? ` as ${s.who.login}` : ""})`);
      } catch (err) {
        this.state = "unavailable";
        this.reason = (err as Error).message || String(err);
        if (this.closed) return;
        this.o.log?.(`${this.name}: unavailable: ${this.reason}; trying again in ${Math.round(this.delay / 1000)} s`);
        this.timer = this.setTimer(() => {
          this.timer = null;
          void this.tryStart();
        }, this.delay);
        this.delay = Math.min(this.delay * 2, RETRY_MAX_MS);
      } finally {
        this.attempt = null;
      }
    })();
    return this.attempt;
  }

  close(): Promise<void> {
    this.closing ??= (async () => {
      this.closed = true;
      if (this.timer !== null) this.clearTimer(this.timer);
      this.timer = null;
      await this.attempt; // an attempt that finishes now stops what it started
      const live = this.live;
      this.live = null;
      await live?.stop();
    })();
    return this.closing;
  }
}
