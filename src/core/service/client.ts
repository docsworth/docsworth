import { randomBytes } from "node:crypto";
import { request } from "node:http";
import { request as httpsRequest } from "node:https";
import { proof } from "../serve/pairing.js";
import type { RepoInfo } from "../serve/repo-host.js";
import { tokenMatches } from "../serve/token.js";
import type { GuestInvited, GuestListing, Invited, PersonListing } from "../team/routes.js";

// The CLI talking to the login service: `install` waiting for it, `status` reading each repo's
// state, `open` asking for a single-use code. Before the token goes anywhere, the server must
// prove it holds it, as the extension makes it (/pair/prove: an HMAC over a fresh nonce and the
// address): a program that took the port while the service was stopped, perhaps under
// another account, gets nothing. Over node:http, so Host and Origin are exactly ours.
//
// In team mode the CLI is the admin: it reads every repo's state at /admin/repos, invites,
// lists and revokes people, and checks the front by sending the same proof through the team
// origin, over HTTPS.

export type Proven = "ok" | "unreachable" | "unrecognised";

interface Answer {
  status: number;
  body: string;
}

function call(port: number, method: string, path: string, headers: Record<string, string>, body: string | undefined, timeoutMs: number): Promise<Answer> {
  return new Promise((done, fail) => {
    const req = request({ host: "127.0.0.1", port, method, path, headers: { host: `127.0.0.1:${port}`, ...headers }, timeout: timeoutMs }, answer(done, fail));
    req.on("timeout", () => req.destroy(new Error("no answer in time")));
    req.on("error", fail);
    req.end(body);
  });
}

/** The same through an https:// origin: the team's front, with `ca` trusted besides Node's own. */
function callThrough(origin: string, method: string, path: string, headers: Record<string, string>, body: string | undefined, timeoutMs: number, ca?: string): Promise<Answer> {
  const u = new URL(origin);
  const host = u.hostname.replace(/^\[(.*)\]$/, "$1");
  return new Promise((done, fail) => {
    const req = httpsRequest({ host, port: u.port || 443, servername: host, method, path, headers, timeout: timeoutMs, ...(ca ? { ca } : {}) }, answer(done, fail));
    req.on("timeout", () => req.destroy(new Error("no answer in time")));
    req.on("error", fail);
    req.end(body);
  });
}

function answer(done: (a: Answer) => void, fail: (err: Error) => void) {
  return (res: import("node:http").IncomingMessage) => {
    let text = "";
    res.setEncoding("utf8");
    res.on("data", (d: string) => {
      if (text.length + d.length <= 1 << 20) text += d; // a megabyte is far more than any answer here
    });
    res.on("end", () => done({ status: res.statusCode ?? 0, body: text }));
    res.on("error", fail);
  };
}

/**
 * Why a connection failed. A name with several addresses (localhost: ::1 and 127.0.0.1) fails as
 * an AggregateError with no message of its own: its parts say why.
 */
function reason(err: unknown): string {
  const e = err as Error & { code?: string; errors?: unknown[] };
  if (e?.message) return e.message;
  const parts = Array.isArray(e?.errors) ? e.errors.map((x) => (x as Error)?.message).filter(Boolean) : [];
  return parts.length ? parts.join("; ") : (e?.code ?? String(err));
}

const parsed = (a: Answer): Record<string, unknown> | null => {
  try {
    const v: unknown = JSON.parse(a.body);
    return v && typeof v === "object" ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
};

/** What the team origin's front does with the CLI's proof: reach this server, or not, and why. */
export type FrontCheck = { ok: true } | { ok: false; why: string };

/** A refusal the service gave, with its code and its own words. */
export class ServiceAnswer extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

export interface ServiceState {
  repos: RepoInfo[];
  /** Whether launchd handed the server its port; null when nothing told it to expect that. */
  portHeld: boolean | null;
}

export interface ClientOptions {
  /** Team mode: the origin people reach the server at (the admin's routes then answer for it). */
  team?: { origin: string };
  /** For tests: a certificate authority to trust for the team origin, besides Node's own. */
  ca?: string;
}

export class ServiceClient {
  private proven: Promise<Proven> | null = null;

  constructor(
    readonly port: number,
    private readonly token: string,
    private readonly timeoutMs = 5000,
    private readonly opts: ClientOptions = {},
  ) {}

  /** Whether the server on the port holds this client's token. Asked once per client. */
  prove(): Promise<Proven> {
    this.proven ??= (async () => {
      const nonce = randomBytes(32).toString("base64url");
      let a: Answer;
      try {
        // Its own pages' Origin: the pairing routes let in only that or an extension's.
        a = await call(this.port, "POST", "/pair/prove", { origin: `http://127.0.0.1:${this.port}`, "content-type": "application/json" }, JSON.stringify({ nonce }), this.timeoutMs);
      } catch {
        return "unreachable";
      }
      const p = parsed(a)?.proof;
      return a.status === 200 && typeof p === "string" && tokenMatches(proof(this.token, this.port, nonce), p) ? "ok" : "unrecognised";
    })();
    return this.proven;
  }

  /**
   * The same proof sent through the team origin, over HTTPS: whether that address reaches this
   * server. The server answers with its own port in the HMAC, so a front that forwards to
   * another Docsworth (or another port) fails, as does one that doesn't forward at all.
   */
  async proveThrough(): Promise<FrontCheck> {
    const origin = this.opts.team?.origin;
    if (!origin) throw new Error("not a team server's client");
    const nonce = randomBytes(32).toString("base64url");
    let a: Answer;
    try {
      a = await callThrough(origin, "POST", "/pair/prove", { origin, "content-type": "application/json" }, JSON.stringify({ nonce }), this.timeoutMs, this.opts.ca);
    } catch (err) {
      return { ok: false, why: `couldn't reach it over HTTPS: ${reason(err)}` };
    }
    const body = parsed(a);
    const p = body?.proof;
    if (a.status === 200 && typeof p === "string")
      return tokenMatches(proof(this.token, this.port, nonce), p)
        ? { ok: true }
        : { ok: false, why: `a Docsworth server answers there, but not this one on port ${this.port}: the front forwards somewhere else` };
    const said = (body?.error as { message?: unknown } | undefined)?.message;
    return { ok: false, why: `it answered ${a.status}${typeof said === "string" ? ` (${said.slice(0, 200)})` : ""}, not as this server: the front should forward ${origin} to http://127.0.0.1:${this.port}` };
  }

  /** A call carrying the token, sent only once the server has proved it holds it. */
  private async authorized(method: string, path: string, body?: unknown): Promise<Record<string, unknown>> {
    const p = await this.prove();
    if (p === "unreachable") throw new ServiceUnreachable(this.port);
    if (p !== "ok") throw new Error(`something on port ${this.port} answers, but isn't the Docsworth service with this token`);
    const headers: Record<string, string> = { authorization: `Bearer ${this.token}` };
    if (body !== undefined) headers["content-type"] = "application/json";
    const a = await call(this.port, method, path, headers, body === undefined ? undefined : JSON.stringify(body), 15_000);
    const got = parsed(a);
    if (a.status === 200 && got) return got;
    const e = got?.error as { code?: unknown; message?: unknown } | undefined;
    if (typeof e?.code === "string" && typeof e.message === "string") throw new ServiceAnswer(a.status, e.code, e.message);
    throw new Error(`the service answered ${a.status} to ${path}`);
  }

  /**
   * Every repo's state, and whether macOS holds the port; a team server answers it at
   * /admin/repos, since /repos is a person's.
   */
  async state(): Promise<ServiceState> {
    const body = await this.authorized("GET", this.opts.team ? "/admin/repos" : "/repos");
    return { repos: Array.isArray(body.repos) ? (body.repos as RepoInfo[]) : [], portHeld: typeof body.port_held === "boolean" ? body.port_held : null };
  }

  /** A single-use code for /connect, valid for a minute. */
  async issueCode(): Promise<string> {
    const body = await this.authorized("POST", "/connect/issue");
    if (typeof body.code !== "string" || !/^[A-Za-z0-9_-]{22}$/.test(body.code)) throw new Error("the service gave no code");
    return body.code;
  }

  /** Team mode: an invite link for a GitHub login, working `hours` (else the registry's default). */
  async invite(login: string, hours?: number): Promise<Invited> {
    return (await this.authorized("POST", "/admin/invite", hours === undefined ? { login } : { login, hours })) as unknown as Invited;
  }

  /** Team mode: lets in someone with no GitHub account, by name, or renews them. */
  async inviteGuest(guest: string, opts: { repos?: readonly string[]; days?: number; hours?: number }): Promise<GuestInvited> {
    return (await this.authorized("POST", "/admin/invite", { guest, ...(opts.repos?.length ? { repos: opts.repos } : {}), ...(opts.days === undefined ? {} : { days: opts.days }), ...(opts.hours === undefined ? {} : { hours: opts.hours }) })) as unknown as GuestInvited;
  }

  /** Team mode: who is connected or invited, and the guests. */
  async people(): Promise<{ people: PersonListing[]; guests: GuestListing[] }> {
    const body = await this.authorized("GET", "/admin/people");
    return { people: Array.isArray(body.people) ? (body.people as PersonListing[]) : [], guests: Array.isArray(body.guests) ? (body.guests as GuestListing[]) : [] };
  }

  /** Team mode: ends a guest's access, by name, and forgets them. */
  async revokeGuest(guest: string): Promise<string[]> {
    const body = await this.authorized("POST", "/admin/revoke", { guest });
    return Array.isArray(body.revoked) ? (body.revoked as string[]) : [];
  }

  /** Team mode: a person's tokens and invite, by login, or one token (and what it connected), by id. */
  async revoke(target: string): Promise<string[]> {
    const body = await this.authorized("POST", "/admin/revoke", { target });
    return Array.isArray(body.revoked) ? (body.revoked as string[]) : [];
  }
}

export class ServiceUnreachable extends Error {
  constructor(readonly port: number) {
    super(`the Docsworth service isn't answering on port ${port}`);
  }
}

/** Waits until the server proves it holds the token, up to `ms`. */
export async function waitForServer(port: number, token: string, ms: number, sleep = (n: number) => new Promise((r) => setTimeout(r, n))): Promise<Proven> {
  const end = Date.now() + ms;
  for (;;) {
    const p = await new ServiceClient(port, token, 2000).prove();
    if (p === "ok" || Date.now() >= end) return p;
    await sleep(250);
  }
}
