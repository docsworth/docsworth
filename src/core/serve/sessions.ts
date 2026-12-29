import { randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { isInitializeRequest, isJSONRPCRequest, type RequestId } from "@modelcontextprotocol/sdk/types.js";
import type { Identity } from "../acl.js";
import { type AuditLog, actorOf, personActor } from "../audit-log.js";
import { auditTransport } from "../mcp/audit-transport.js";
import { createMcpServer } from "../mcp/server.js";
import { type IdentitySource, KnowledgeService, RepoLoader } from "../service.js";
import { settled, snapshotIfKept } from "../store.js";
import type { Person } from "../team/people.js";
import type { TeamWrites } from "../team/writes.js";
import { WRITE_TOOLS } from "../tool-registry.js";

// One MCP session per browser tab or extension: its own Streamable HTTP transport, wrapped
// by the audit transport, serving its own McpServer over its own KnowledgeService. The
// service holds the session's taint set (what team-only pages it has seen), so taint is
// per tab, not per server. All sessions share the identity (one user per server), the
// audit log, and one load of the repo with its file watcher (RepoLoader).
//
// In team mode each request comes with the person whose token it carries. A session is then
// that token's: only it finds the session again. It answers by the person's identity, never
// the server's, and its calls are recorded as theirs. Each person has a cap of their own, and
// makes room only by closing their own idlest session; the repo's cap is never made room in.

export interface SessionOptions {
  root: string;
  identity: IdentitySource;
  /** The identity proven at server start, to attribute the first event of each session. */
  who: Identity;
  audit: AuditLog | null;
  includeQueries: boolean;
  now: () => Date;
  maxSessions?: number;
  /** How long a session may be quiet before it's closed (SESSION_IDLE_MS). */
  idleMs?: number;
  log?: (msg: string) => void;
  /** Docsworth pro's commands when pro is installed and loads, for `ui_capabilities` (none otherwise). */
  proCommands?: readonly string[];
  /**
   * Team mode: the identity a person's sessions answer by. A table with it serves only people,
   * each by their token; one without it refuses them, and never serves one as the server.
   */
  personIdentity?: (person: Person) => IdentitySource;
  /** Team mode: the writes hook of a person's session, which credits them and keeps the ledger. */
  teamWrites?: (person: Person) => TeamWrites;
  /** Team mode: the repository and org people are checked against; a config naming others is never loaded. */
  pin?: { repo: string; org: string };
  /** Team mode: the sessions one person may hold at once (MAX_PER_PERSON). */
  maxPerPerson?: number;
}

interface Session {
  http: StreamableHTTPServerTransport;
  server: McpServer;
  service: KnowledgeService;
  lastUsed: number;
  /** Requests in flight: a session busy answering is never idle. */
  active: number;
  /** Its writes under way, each from the call to its answer. */
  writing: Set<RequestId>;
  /** In team mode, the id of the personal token that opened it: no other token finds it. */
  owner?: string;
  /** In team mode, its person, whose cap it counts against. */
  userId?: number;
}

/** A server's sessions in local mode, one person's in team mode. */
export const MAX_SESSIONS = 16;
export const MAX_PER_PERSON = MAX_SESSIONS;
/** A repo's sessions in team mode, everyone's together. */
export const MAX_TEAM_SESSIONS = 256;
/** An initialize request is a few hundred bytes; a first request bigger than this isn't one. */
const MAX_START_BYTES = 64 * 1024;
/** The largest `/mcp` request: 10 MiB of attachments is about 13.4 MB of base64, and the rest of the call. */
export const MAX_REQUEST_BYTES = 16 * 1024 * 1024;
/**
 * A session quiet for a day is closed. Not sooner: a phone sleeps for hours with a page open, and what
 * someone wrote on it can be sent only in the session they wrote it in, which knows what they'd read.
 */
export const SESSION_IDLE_MS = 24 * 60 * 60_000;
/** One quiet for this long gives way sooner, where the repo is full: a closed tab never says so. */
export const SESSION_YIELD_MS = 30 * 60_000;
/** How long a server that's stopping waits for writes under way. macOS ends a service 5 s after it asks it to stop. */
const WRITES_FINISH_MS = 3000;

/** Keeps `writing` to the writes a session was sent and hasn't answered. After `connect`, which sets what's wrapped here. */
function noteWrites(transport: Transport, writing: Set<RequestId>): void {
  const [receive, send] = [transport.onmessage, transport.send.bind(transport)];
  transport.onmessage = (message, extra) => {
    if (isJSONRPCRequest(message) && message.method === "tools/call" && WRITE_TOOLS.has(String(message.params?.name))) writing.add(message.id);
    receive?.(message, extra);
  };
  transport.send = async (message, options) => {
    if (!("method" in message) && message.id !== undefined) writing.delete(message.id);
    await send(message, options);
  };
}

function json(res: ServerResponse, status: number, body: object): void {
  res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
}

const NOT_A_START = { status: 400, error: { code: "invalid", message: "start a session with an initialize request" } };

/**
 * A first request's body, if it can start a session: the headers the transport requires,
 * and exactly one initialize request. Checked before a slot is counted or reclaimed, so a
 * request the transport would refuse can't close someone's idle session for nothing.
 */
async function startBody(req: IncomingMessage): Promise<{ body: unknown } | { status: number; error: { code: string; message: string } }> {
  const accept = req.headers.accept ?? "";
  if (!accept.includes("application/json") || !accept.includes("text/event-stream"))
    return { status: 406, error: { code: "invalid", message: "the client must accept both application/json and text/event-stream" } };
  if (!(req.headers["content-type"] ?? "").includes("application/json")) return { status: 415, error: { code: "invalid", message: "the body must be application/json" } };
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > MAX_START_BYTES) return NOT_A_START;
    chunks.push(chunk);
  }
  let body: unknown;
  try {
    body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    return NOT_A_START;
  }
  const only = Array.isArray(body) ? (body.length === 1 ? body[0] : undefined) : body;
  return isInitializeRequest(only) ? { body } : NOT_A_START;
}

export class SessionTable {
  private readonly sessions = new Map<string, Session>();
  /** Sessions being set up: counted against the cap before they have an id. */
  private starting = 0;
  /** Team mode: each person's sessions being set up, counted against their own cap. */
  private readonly startingBy = new Map<number, number>();
  /** One load of the repo for every session; its watcher marks it stale on any change. */
  readonly loader: RepoLoader;
  private readonly sweeper: NodeJS.Timeout;
  private readonly max: number;
  private readonly perPerson: number;
  private readonly idleMs: number;

  constructor(private readonly opts: SessionOptions) {
    this.max = opts.maxSessions ?? (opts.personIdentity ? MAX_TEAM_SESSIONS : MAX_SESSIONS);
    this.perPerson = opts.maxPerPerson ?? MAX_PER_PERSON;
    this.idleMs = opts.idleMs ?? SESSION_IDLE_MS;
    // One load and one watcher for every session: a change marks the load stale, and the
    // next call from any session builds a new one, never in the middle of a write that is
    // still landing. It watches pages only. The config and CODEOWNERS (the policy, admins,
    // owners) sit outside the knowledge root, and every call already stats them, so a
    // tightened policy applies to an open session's next call (test/serve.test.ts,
    // "applies a tightened policy"). Its index keeps each page's words in order, for the web
    // app's quoted phrases (`ui_search`).
    // Records are judged by the clock the sessions answer by (`--as-of` included).
    this.loader = new RepoLoader(opts.root, { positions: true, now: opts.now, ...(opts.pin ? { pin: opts.pin } : {}) });
    // A new load is built inside one session's call; every session with nothing in flight
    // moves onto it now, and a busy one when its last request ends (handle). So however
    // the repo changes, the sessions hold one load between them, not one each.
    this.loader.onLoad = () => {
      for (const s of this.sessions.values()) if (s.active === 0) s.service.release();
      // In local mode outside git, a change the watcher saw becomes a version of the folder's
      // hidden history, if it keeps one: never waiting on a write, only logging a failure.
      const loaded = this.loader.latest();
      if (loaded) void snapshotIfKept(opts.root, loaded.repo.config);
    };
    this.loader.watch();
    this.sweeper = setInterval(() => void this.sweep(), Math.min(60_000, this.idleMs));
    this.sweeper.unref();
  }

  get size(): number {
    return this.sessions.size;
  }

  /** The services of live sessions (tests). */
  services(): KnowledgeService[] {
    return [...this.sessions.values()].map((s) => s.service);
  }

  /** A request to the repo's MCP route; in team mode, `person` is whose token it carries. */
  async handle(req: IncomingMessage, res: ServerResponse, person?: Person): Promise<void> {
    // A table serves people or it doesn't: a person is never served as the server, nor the
    // server's token where each person has their own.
    if (person && !this.opts.personIdentity) return json(res, 503, { error: { code: "unavailable", message: "this repository can't serve people's sessions yet" } });
    if (!person && this.opts.personIdentity)
      return json(res, 503, { error: { code: "unavailable", message: "this repository's sessions are for people, each with their own token" } });
    const sid = req.headers["mcp-session-id"];
    if (sid !== undefined) {
      const found = typeof sid === "string" ? this.sessions.get(sid) : undefined;
      // Only the token that opened a session finds it: any other gets what an unknown id gets.
      const session = found && found.owner === person?.tokenId ? found : undefined;
      if (!session) return json(res, 404, { error: { code: "not_found", message: "no such session; it may have expired: start a new one" } });
      session.active++;
      try {
        return await session.http.handleRequest(req, res);
      } finally {
        session.active--;
        session.lastUsed = Date.now();
        if (session.active === 0) session.service.release();
      }
    }
    if (req.method !== "POST") return json(res, 400, { error: NOT_A_START.error });
    const first = await startBody(req);
    if (!("body" in first)) return json(res, first.status, { error: first.error });
    // Checked and counted with no await in between, so concurrent starts can't pass the cap.
    // A full server makes room by closing the session idle longest: a closed tab never
    // tells the server, so refusing would lock the user out until it expired. Only when
    // every slot is busy (answering, or still starting) is a new one refused. In team mode a
    // person at their own cap makes room among their own sessions; at the repo's cap with
    // room of their own, someone else's is closed for them only if it has been quiet for a while.
    let reclaimed: Session | undefined;
    const full = this.sessions.size + this.starting >= this.max;
    if (person) {
      const mine = [...this.sessions.values()].filter((s) => s.userId === person.userId).length + (this.startingBy.get(person.userId) ?? 0);
      if (mine >= this.perPerson) {
        reclaimed = this.idlest((s) => s.userId === person.userId);
        if (!reclaimed)
          return json(res, 503, { error: { code: "unavailable", message: `you have ${this.perPerson} sessions open on this repository, all busy; try again in a moment` } });
      } else if (full) {
        const quiet = Date.now() - SESSION_YIELD_MS;
        reclaimed = this.idlest((s) => s.lastUsed < quiet);
        if (!reclaimed) return json(res, 503, { error: { code: "unavailable", message: `this repository is answering ${this.max} sessions at once; try again in a moment` } });
      }
    } else if (full) {
      reclaimed = this.idlest();
      if (!reclaimed)
        return json(res, 503, { error: { code: "unavailable", message: `this server is answering ${this.max} sessions at once; try again in a moment` } });
    }
    if (reclaimed) this.sessions.delete(reclaimed.http.sessionId!); // out of the table before any await
    // This start's slot: counted in `starting` until its session joins the table, then
    // there instead (never in both, or a start beside a slow first answer finds no room).
    this.starting++;
    if (person) this.startingBy.set(person.userId, (this.startingBy.get(person.userId) ?? 0) + 1);
    let reserved = true;
    const joined = () => {
      if (reserved) {
        this.starting--;
        if (person) {
          const n = this.startingBy.get(person.userId)! - 1;
          if (n) this.startingBy.set(person.userId, n);
          else this.startingBy.delete(person.userId);
        }
      }
      reserved = false;
    };
    try {
      if (reclaimed) await reclaimed.server.close().catch((err: unknown) => this.opts.log?.(`closing an idle session failed: ${(err as Error).message}`));
      const session = await this.open(joined, person);
      try {
        await session.http.handleRequest(req, res, first.body); // the body is read: hand it over
      } finally {
        // Busy from birth: the session joins the table while this request is still
        // being answered, so a sweep in between must not take it.
        session.active--;
        session.lastUsed = Date.now();
        if (session.active === 0) session.service.release(); // as for any request (above)
      }
      // A first request that wasn't an initialize gets the SDK's error and no session.
      if (!session.http.sessionId) await session.server.close();
    } finally {
      joined();
    }
  }

  private async open(joined: () => void, person?: Person): Promise<Session> {
    const o = this.opts;
    // A person's session answers by their identity, resolved now for its first tool list
    // (the server's would list what the server may call); if that fails, every call still
    // resolves it, and is checked against it.
    const identity = person ? o.personIdentity!(person) : o.identity;
    const who = person ? await identity.get().catch(() => undefined) : o.who;
    const actor = person ? (id: Identity) => ({ ...actorOf(id), token: person.tokenId, via: "team" as const }) : actorOf;
    const service = new KnowledgeService(o.root, identity, o.now, this.loader, person && o.teamWrites ? o.teamWrites(person) : undefined);
    const http = new StreamableHTTPServerTransport({
      sessionIdGenerator: randomUUID,
      enableJsonResponse: true,
      // propose_edit's attachments: up to 10 MiB of files, as base64, in one call.
      maxRequestBodySize: MAX_REQUEST_BYTES,
      onsessioninitialized: (id) => {
        this.sessions.set(id, session);
        joined();
      },
    });
    const transport = o.audit
      ? auditTransport(http, o.audit, () => identity.get(), {
          includeQueries: o.includeQueries,
          initialActor: who ? actor(who) : personActor({ login: person!.login, tokenId: person!.tokenId }),
          actorOf: actor,
          known: () => service.knownValues(),
          snapshot: () => service.snapshot(),
          log: o.log,
        })
      : http;
    // On the wrapper, not on `http`: the audit transport takes over the inner onclose.
    // Set before connect, which chains the server's own handler after this one.
    transport.onclose = () => {
      if (http.sessionId) this.sessions.delete(http.sessionId);
      service.close();
    };
    const server = createMcpServer(service, { who, whoami: () => identity.get(), surface: "http", proCommands: o.proCommands });
    const session: Session = { http, server, service, lastUsed: Date.now(), active: 1, writing: new Set(), ...(person ? { owner: person.tokenId, userId: person.userId } : {}) };
    await server.connect(transport);
    noteWrites(http, session.writing); // not on the wrapper: a call is audited, which takes a while, before that has it
    return session;
  }

  /** The session that has had no request in flight for longest, if any, of those `which` takes. */
  private idlest(which: (s: Session) => boolean = () => true): Session | undefined {
    let found: Session | undefined;
    for (const s of this.sessions.values()) if (which(s) && s.active === 0 && (!found || s.lastUsed < found.lastUsed)) found = s;
    return found;
  }

  /** Closes the sessions opened with any of these tokens (team mode's revoke). */
  async closeTokens(ids: readonly string[]): Promise<void> {
    if (!ids.length) return;
    const gone = [...this.sessions.values()].filter((s) => s.owner !== undefined && ids.includes(s.owner));
    for (const s of gone) this.sessions.delete(s.http.sessionId!);
    await Promise.all(gone.map((s) => s.server.close()));
  }

  /** Close sessions idle longer than the limit, never one with a request in flight. */
  async sweep(now = Date.now()): Promise<void> {
    const idle = [...this.sessions.values()].filter((s) => s.active === 0 && now - s.lastUsed > this.idleMs);
    // Out of the table first, so a start can't pick one of these to reclaim as well.
    for (const s of idle) this.sessions.delete(s.http.sessionId!);
    await Promise.all(idle.map((s) => s.server.close()));
  }

  async close(): Promise<void> {
    clearInterval(this.sweeper);
    this.loader.close();
    // A write under way finishes first: one still being checked would be dropped, and a change on GitHub, which
    // is several requests, left half made. A few seconds at most, since one may wait on something that never comes.
    const until = Date.now() + WRITES_FINISH_MS;
    while (Date.now() < until && [...this.sessions.values()].some((s) => s.writing.size)) await new Promise((done) => setTimeout(done, 20));
    await Promise.all([...this.sessions.values()].map((s) => s.server.close()));
    // A snapshot still running (a reload's, or a read whose client left) finishes first: its git
    // would go on writing the folder's history after this process exits.
    await settled(this.opts.root);
  }
}
