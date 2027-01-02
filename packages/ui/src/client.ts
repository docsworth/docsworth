// A small client for Docsworth's MCP server over Streamable HTTP (`docsworth serve`'s /mcp):
// initialize once, then tools/call, with the session id and the bearer token on every
// request. The server answers in JSON (enableJsonResponse), so no event stream is read.

import { REPO_NAME } from "./base.js";
import { isPersonalToken, parseInvite } from "./link.js";

export const PROTOCOL_VERSION = "2025-06-18";

/** A refusal or failure, with the server's structured code (not_found, forbidden, …). */
export class DocsworthError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

export interface ClientOptions {
  /** The server's origin, e.g. http://127.0.0.1:4747. */
  url: string;
  /**
   * The bearer token, or a function that gives it for each request. The extension passes a
   * function that first has the server prove it holds the token, and throws if it can't:
   * then the request isn't sent at all.
   */
  token: string | (() => Promise<string>);
  /** The repo's MCP path: `/mcp` (the default) on a server of one repo, `/r/<name>/mcp` on the service. */
  path?: string;
  /** Who this client is, for the audit log ("docsworth-web", "docsworth-extension"). */
  name?: string;
  fetch?: typeof fetch;
  /**
   * A session this tab opened before (kept in sessionStorage across reloads, so reloading
   * doesn't open a new one each time). If the server has expired it, a new one starts.
   */
  session?: string | null;
  /** Called with each new session id, so the host can keep it. */
  onSession?: (id: string) => void;
  /** Called when the session ends after it answered: the host forgets it and reloads. */
  onSessionLost?: () => void;
  /**
   * Called when the server refuses the token (a 401) on any request, not only the first: a
   * person revoked while their tab is open finds out at their next click, from the host's
   * screen for a refused token, rather than as an error inside a view.
   */
  onUnauthorized?: () => void;
}

/** A repo the server serves, as `/repos` says: its name, its state, and who it reads as or why it can't. */
export interface RepoInfo {
  name: string;
  state: "starting" | "ready" | "unavailable";
  mode?: "github" | "local";
  login?: string | null;
  reason?: string;
  /** GitHub can't be reached, so only internal pages are answered, read-only. */
  github?: "unreachable";
  /** Team mode: what GitHub lets the person do in the repo. */
  access?: "read" | "write";
}

/** Team mode: who a person's token is (`GET /me`), and each repo they can access. */
export interface Me {
  /** Null for a guest, who has no GitHub account. */
  login: string | null;
  /** A guest's name, and when their access ends. */
  guest?: string;
  until?: string;
  repos: { name: string; access: "read" | "write" }[];
}

type ToolResult = { isError?: boolean; structuredContent?: Record<string, any>; content?: { type: string; text?: string }[] };

/** A person's token the server refused: revoked, or unused too long. Only a new invite helps. */
const PERSON_REFUSED = "the server no longer takes this browser's token: ask its admin for a new invite";

const sessionExpired = () =>
  new DocsworthError("session_expired", "This tab's session with docsworth serve ended (it was unused for a day, the server restarted, or it was idle longest when the server needed room for another tab). Reload the page to start a new one.");

export class DocsworthClient {
  private session: string | null = null;
  private starting: Promise<void> | null = null;
  /**
   * Request ids start at a random point, not 0: another client may be using this session (the
   * page before a reload, a remount with the same token, a duplicated tab), and the server
   * refuses an id still in flight in it. Starts drawn from 2^48 practically never come within a
   * page's requests of each other, and stay far below Number.MAX_SAFE_INTEGER.
   */
  private nextId = Math.floor(Math.random() * 2 ** 48);
  /** A call was answered in this session, so the page may show what it said. */
  private served = false;
  /** That session ended: nothing more runs until the page reloads. */
  private lost = false;
  /** The token sent last is a person's (team mode), so a refusal is said in a team's words. */
  private personal = false;
  /** Since when GitHub can't be reached, as the last answer said; null while it can. */
  outage: string | null = null;
  private readonly heeding = new Set<(since: string | null) => void>();

  /** Calls `heed` when an answer says that GitHub went away, or that it's back; returns how to stop. */
  onOutage(heed: (since: string | null) => void): () => void {
    this.heeding.add(heed);
    return () => void this.heeding.delete(heed);
  }

  private hear(result: ToolResult): void {
    const since = result.structuredContent?.github_unreachable?.since;
    const now = typeof since === "string" ? since : null;
    if (now === this.outage) return;
    this.outage = now;
    for (const heed of this.heeding) heed(now);
  }

  /**
   * The session a call has been answered in, or null before one has. The edit and capture screens
   * offer back only a draft kept in this same session: a new one (the old one expired, or the
   * server restarted) holds none of the old one's taint.
   */
  get sessionId(): string | null {
    return this.served && !this.lost ? this.session : null;
  }

  constructor(private readonly opts: ClientOptions) {
    if (opts.session) {
      this.session = opts.session;
      this.starting = Promise.resolve();
    }
  }

  private async send(method: "POST" | "DELETE", body?: object, session = this.session): Promise<Response> {
    const fetchImpl = this.opts.fetch ?? globalThis.fetch.bind(globalThis);
    // Resolved for every request, outside the catch below: a resolver's own error (the
    // server didn't prove it holds the token) must reach the caller as itself.
    const token = await this.token();
    const headers: Record<string, string> = {
      authorization: `Bearer ${token}`,
      accept: "application/json, text/event-stream",
      ...(body ? { "content-type": "application/json" } : {}),
      ...(session ? { "mcp-session-id": session, "mcp-protocol-version": PROTOCOL_VERSION } : {}),
    };
    const url = new URL(this.opts.path ?? "/mcp", this.opts.url);
    // The browser's own words for a server that isn't there ("Failed to fetch") tell a person
    // nothing: say which server didn't answer. The next call tries again.
    return fetchImpl(url, { method, headers, body: body ? JSON.stringify(body) : undefined })
      .catch(() => {
        throw new DocsworthError("unreachable", `No docsworth serve answered at ${url.origin}. Is it running, on that port?`);
      })
      .then((res) => this.answered(res));
  }

  /** The token for a request, noting whose it is. */
  private async token(): Promise<string> {
    const token = typeof this.opts.token === "string" ? this.opts.token : await this.opts.token();
    this.personal = isPersonalToken(token);
    return token;
  }

  /** Every answer passes here: a refused token tells the host. */
  private answered(res: Response): Response {
    if (res.status === 401) this.opts.onUnauthorized?.();
    return res;
  }

  private async failure(res: Response): Promise<DocsworthError> {
    const body = (await res.json().catch(() => null)) as { error?: { code?: string; message?: string } } | null;
    if (res.status === 401) return new DocsworthError("unauthorized", this.personal ? PERSON_REFUSED : "the server didn't accept this link's token; open the URL `docsworth serve` printed");
    return new DocsworthError(body?.error?.code ?? `http_${res.status}`, body?.error?.message ?? `the server answered ${res.status}`);
  }

  /**
   * The repos this server serves (`GET /repos`, with the same token), or null from a server
   * that doesn't list them (one older than the login service).
   */
  async repos(): Promise<RepoInfo[] | null> {
    const fetchImpl = this.opts.fetch ?? globalThis.fetch.bind(globalThis);
    const token = await this.token();
    const res = await fetchImpl(new URL("/repos", this.opts.url), { headers: { authorization: `Bearer ${token}` } })
      .catch(() => {
        throw new DocsworthError("unreachable", `No docsworth serve answered at ${new URL(this.opts.url).origin}. Is it running, on that port?`);
      })
      .then((r) => this.answered(r));
    if (res.status === 404) return null;
    if (!res.ok) throw await this.failure(res);
    const body = (await res.json().catch(() => null)) as { repos?: unknown } | null;
    // Names go into URLs: only names the server could have given are kept.
    return Array.isArray(body?.repos) ? (body.repos as RepoInfo[]).filter((r) => typeof r?.name === "string" && REPO_NAME.test(r.name) && typeof r.state === "string") : null;
  }

  /** A team server's route for the token's person (`/me`, `/me/invite`): its JSON answer. */
  private async person(path: string, method: "GET" | "POST"): Promise<Record<string, unknown>> {
    const fetchImpl = this.opts.fetch ?? globalThis.fetch.bind(globalThis);
    const token = await this.token();
    const url = new URL(path, this.opts.url);
    const res = await fetchImpl(url, { method, headers: { authorization: `Bearer ${token}` } })
      .catch(() => {
        throw new DocsworthError("unreachable", `No Docsworth answered at ${url.origin}.`);
      })
      .then((r) => this.answered(r));
    if (res.status === 401) throw new DocsworthError("unauthorized", PERSON_REFUSED);
    if (!res.ok) throw await this.failure(res);
    const body = (await res.json().catch(() => null)) as Record<string, unknown> | null;
    if (!body || typeof body !== "object") throw new DocsworthError("garbled", "the server's answer wasn't JSON");
    return body;
  }

  /** Team mode: who this token is, and the repos they can access. */
  async me(): Promise<Me> {
    const body = await this.person("/me", "GET");
    const guest = body.login === null && typeof body.guest === "string" ? body.guest : null;
    if (typeof body.login !== "string" && guest === null) throw new DocsworthError("garbled", "the server didn't say who this is");
    const repos = Array.isArray(body.repos) ? (body.repos as Me["repos"]).filter((r) => typeof r?.name === "string" && REPO_NAME.test(r.name) && (r.access === "read" || r.access === "write")) : [];
    return { ...(guest === null ? { login: body.login as string } : { login: null, guest, ...(typeof body.until === "string" ? { until: body.until } : {}) }), repos };
  }

  /**
   * Team mode: a single-use invite for this person, to connect another browser or the extension
   * (`POST /me/invite`). Only a link to this same server is taken.
   */
  async selfInvite(): Promise<{ link: string; expires: string }> {
    const body = await this.person("/me/invite", "POST");
    const link = typeof body.link === "string" ? parseInvite(body.link) : null;
    if (!link || link.origin !== new URL(this.opts.url).origin || typeof body.expires !== "string") throw new DocsworthError("garbled", "the server's invite isn't a link to itself");
    return { link: `${link.origin}/#i=${link.code}`, expires: body.expires };
  }

  /** Opens the session; concurrent callers share one initialize. */
  start(): Promise<void> {
    this.starting ??= (async () => {
      const res = await this.send("POST", {
        jsonrpc: "2.0",
        id: ++this.nextId,
        method: "initialize",
        params: { protocolVersion: PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: this.opts.name ?? "docsworth-web", version: "0.10.2" } },
      });
      if (!res.ok) throw await this.failure(res);
      const session = res.headers.get("mcp-session-id");
      if (!session) throw new DocsworthError("invalid", "the server opened no session");
      // The session is kept only once acknowledged: one that wasn't is closed, never reused,
      // or the next initialize would carry it and be refused.
      const ack = await this.send("POST", { jsonrpc: "2.0", method: "notifications/initialized" }, session);
      if (!ack.ok) {
        const err = await this.failure(ack);
        await this.send("DELETE", undefined, session).catch(() => undefined);
        throw err;
      }
      if (this.lost) {
        // The tab ended while this session opened: close it rather than keep it.
        await this.send("DELETE", undefined, session).catch(() => undefined);
        throw sessionExpired();
      }
      this.session = session;
      this.opts.onSession?.(session);
    })().catch((err: unknown) => {
      this.starting = null; // let the next call try again
      throw err;
    });
    return this.starting;
  }

  /**
   * Calls a tool and returns its structured result, or throws its structured error.
   *
   * The server's taint check is per session, and so per tab (docs/security-model.md). When
   * the server no longer knows the session (idle for a day, reclaimed for another tab, or restarted), a new one
   * holds none of the reads behind what this tab shows. So a new session is started only
   * while nothing has been shown: a reloaded tab whose kept session had expired. Once a call
   * has been answered, a lost session ends the tab: this call and every later one, writes
   * included, throw `session_expired` until the page reloads and reads its views again. An
   * answer that arrives from a session the tab has already left is never shown either: it
   * ends the tab, since what it says isn't in the session the tab now uses.
   */
  async call<T>(tool: string, args: Record<string, unknown> = {}, retried = false): Promise<T> {
    if (this.lost) throw sessionExpired();
    await this.start();
    if (this.lost) throw sessionExpired(); // the tab ended while this call waited for a session
    const used = this.session;
    const res = await this.send("POST", { jsonrpc: "2.0", id: ++this.nextId, method: "tools/call", params: { name: tool, arguments: args } });
    if (res.status === 404) {
      // Refused on a session another call already left: this one ran nowhere, so it runs in
      // the session the tab uses now.
      if (used !== this.session && !this.lost && !retried) return this.call<T>(tool, args, true);
      // Refused on the session the tab uses, before anything was shown: start over, once.
      if (used === this.session && !this.served && !retried) {
        this.session = null;
        this.starting = null;
        return this.call<T>(tool, args, true);
      }
      this.end();
      throw sessionExpired();
    }
    if (!res.ok) throw await this.failure(res);
    const msg = (await res.json()) as { result?: ToolResult; error?: { code: number; message: string } };
    if (used !== this.session) {
      this.end();
      throw sessionExpired();
    }
    this.served = true;
    if (msg.error) throw new DocsworthError(`jsonrpc_${msg.error.code}`, msg.error.message);
    const result = msg.result ?? {};
    this.hear(result);
    const text = result.content?.find((c) => c.type === "text")?.text ?? "";
    if (result.isError) {
      const e = result.structuredContent?.error as { code?: string; message?: string } | undefined;
      // A tool the policy disabled is refused by the SDK, with text and no structured error.
      throw new DocsworthError(e?.code ?? (/ disabled$/.test(text) ? "forbidden" : "error"), e?.message ?? text.replace(/^MCP error -?\d+: /, ""));
    }
    return (result.structuredContent ?? {}) as T;
  }

  /**
   * Keeps the session from going idle while a screen holds unsent changes: an MCP ping, so no tool
   * runs and nothing is audited. Does nothing without a session; a failure is the next call's to say.
   */
  async ping(): Promise<void> {
    if (this.lost || !this.session) return;
    await this.send("POST", { jsonrpc: "2.0", id: ++this.nextId, method: "ping" }).catch(() => undefined);
  }

  /**
   * Whether the session behind what this tab shows is still there: false only where the server says it
   * isn't, undefined where it couldn't be asked. For someone coming back to the tab, before they write
   * what couldn't be sent. Asking changes nothing: the next call still ends the tab.
   */
  async sessionLives(): Promise<boolean | undefined> {
    if (this.lost) return false;
    const asked = this.sessionId;
    if (!asked) return true; // nothing shown yet: the next call starts another
    const res = await this.send("POST", { jsonrpc: "2.0", id: ++this.nextId, method: "ping" }).catch(() => null);
    return !res || res.status >= 500 ? undefined : res.status !== 404;
  }

  /** The session is gone and the tab has shown what it said: nothing more runs until a reload. */
  private end(): void {
    if (this.lost) return;
    this.lost = true;
    this.session = null;
    this.starting = null;
    this.opts.onSessionLost?.();
  }

  /** Ends this session here and on the server, for the reload that follows to start one that has read nothing. */
  async startAgain(): Promise<void> {
    await this.close();
    this.end();
  }

  /** Ends the session on the server. */
  async close(): Promise<void> {
    if (!this.session) return;
    await this.send("DELETE").catch(() => undefined);
    this.session = null;
    this.starting = null;
  }
}
