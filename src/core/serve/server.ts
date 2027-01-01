import { createReadStream, statSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { extname, join, resolve, sep } from "node:path";
import { FAILS_CLOSED, recordTeamStep } from "../audit-log.js";
import type { Check, PeopleStore, Person } from "../team/people.js";
import { handleAdmin, handleClaim, handleMe, reposFor, type TeamContext } from "../team/routes.js";
import type { TeamConfig } from "../service/registry.js";
import { type AccessRules, checkOrigin, checkToken, corsHeaders, namesTeamHost, type Verdict } from "./auth.js";
import { CODE_TTL_MS, ConnectCodes, handleConnect } from "./connect.js";
import type { Ask } from "./dialog.js";
import { isOwnSocket } from "./handed-socket.js";
import { type AuditTarget, handlePair, isPairPath, recordStep } from "./pair-routes.js";
import { Pairings } from "./pairing.js";
import { fixedRepo, type RepoHost, type RepoInfo, repoName, type Started } from "./repo-host.js";
import type { SessionOptions, SessionTable } from "./sessions.js";

// `docsworth serve`: knowledge repos over MCP (Streamable HTTP), for the web app and the
// browser extension, plus the web app's static files at /. Bound to 127.0.0.1 only. Each repo
// is at /r/<name>/mcp; a server with one repo (`docsworth serve <dir>`) also answers at /mcp, as
// it always has, and the login service serves every registered repo. Every response carries
// the security headers; the MCP routes, /repos and /connect/issue also need the bearer token,
// one per server. The static files hold no data: everything the app shows comes through a
// repo's MCP route, under that repo's ACL, gate, policy, taint check and audit log, as an
// agent's stdio session. Two kinds of route need no token: pairing's, for the extension and the
// web app's Connect, and /connect, which trades the single-use code in a link serve or
// `docsworth open` opens for the token, for this server's own pages only.

export const DEFAULT_PORT = 4747;

/** Sent on every response, the static app's included. */
export const SECURITY_HEADERS: Readonly<Record<string, string>> = {
  "content-security-policy":
    "default-src 'self'; img-src 'self' data:; connect-src 'self'; base-uri 'none'; object-src 'none'; form-action 'none'; frame-ancestors 'none'",
  "referrer-policy": "no-referrer",
  "x-content-type-options": "nosniff",
};

const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".json": "application/json",
  ".woff2": "font/woff2",
};

export interface ServerOptions {
  port: number;
  /** launchd hands over the port: standard input is its listening socket, if it got the port. */
  socketOnStdin?: boolean;
  token: string;
  extensions: ReadonlySet<string>;
  /** The built web app (dist/web), or null to serve the API only. */
  webRoot: string | null;
  /** Pairing: the dialog (absent where there's none) and, for one repo, its name for it (else each repo's name). */
  pairing?: { ask?: Ask; label?: string };
  /** For tests: how long a pairing route, or /connect, waits for its body. */
  pairBodyTimeoutMs?: number;
  log?: (msg: string) => void;
  /** Team mode: people reach the server through a TLS front, each with a personal token. */
  team?: TeamServer;
}

/** What team mode needs beyond the server's own: its people, and GitHub's answers about them. */
export interface TeamServer {
  config: TeamConfig;
  people: PeopleStore;
  access: TeamContext["access"];
  user: TeamContext["user"];
  guestRepos: TeamContext["guestRepos"];
  /** Records a step of a token's life. By default, in every started repo's audit log (tests may replace it). */
  step?: TeamContext["step"];
}

/** One repo, proven before the server starts: `docsworth serve <dir>`. */
export interface ServeOptions extends ServerOptions, SessionOptions {}

/** The login service's repos, each started on its own. */
export interface ReposServeOptions extends ServerOptions {
  repos: readonly RepoHost[];
}

/** How long `/repos` waits for repos still starting before it answers with their state. */
export const REPOS_WAIT_MS = 10_000;

export interface Serving {
  server: Server;
  /** The first repo's sessions (`docsworth serve <dir>` has one repo, started before it listens). */
  sessions: SessionTable;
  hosts: readonly RepoHost[];
  port: number;
  /** The URL to open, with the token in the fragment (never sent to the server). */
  url: string;
  /** A link for serve to open itself: a new single-use code in the fragment, which the app trades at /connect. */
  connectLink(): string;
  close(): Promise<void>;
}

function refuse(res: ServerResponse, v: Extract<Verdict, { ok: false }>, extra: Record<string, string> = {}, code?: string): void {
  const auth = v.status === 401 ? { "www-authenticate": 'Bearer realm="docsworth"' } : {};
  res.writeHead(v.status, { ...SECURITY_HEADERS, ...extra, ...auth, "content-type": "application/json" });
  res.end(JSON.stringify({ error: { code: code ?? (v.status === 401 ? "unauthorized" : "forbidden"), message: v.message } }));
}

const json = (res: ServerResponse, status: number, body: unknown, extra: Record<string, string> = {}) =>
  void res.writeHead(status, { ...extra, "content-type": "application/json" }).end(JSON.stringify(body));

type ApiRoute = { kind: "mcp"; repo: string | null } | { kind: "repos" } | { kind: "issue" } | { kind: "me" } | { kind: "admin" };

/**
 * The routes that need a token: a repo's MCP, the list of repos, and a code for `docsworth
 * open`; in team mode also a person's own (`/me`), and the admin's (`/admin/…`).
 */
function apiRoute(pathname: string, team: boolean): ApiRoute | null {
  if (pathname === "/mcp") return { kind: "mcp", repo: null };
  if (pathname === "/repos") return { kind: "repos" };
  if (pathname === "/connect/issue") return { kind: "issue" };
  if (team && (pathname === "/me" || pathname === "/me/invite" || pathname === "/me/revoke")) return { kind: "me" };
  if (team && /^\/admin\/(invite|people|revoke|repos)$/.test(pathname)) return { kind: "admin" };
  const m = /^\/r\/([^/]+)\/mcp$/.exec(pathname);
  return m ? { kind: "mcp", repo: m[1]! } : null;
}

/** A file under `webRoot` for a URL path, or the app's index for a client-side route. */
function staticFile(webRoot: string, pathname: string): string | null {
  let rel: string;
  try {
    rel = decodeURIComponent(pathname);
  } catch {
    return null;
  }
  if (rel.includes("\0")) return null;
  const root = resolve(webRoot);
  const file = resolve(root, `.${rel.endsWith("/") ? `${rel}index.html` : rel}`);
  if (file !== root && !file.startsWith(root + sep)) return null; // never outside the app
  try {
    if (statSync(file).isFile()) return file;
  } catch {
    /* not a file: maybe a client-side route */
  }
  // A path without an extension is one of the app's routes (/p/<id>, /graph): its index.
  return extname(rel) === "" ? join(root, "index.html") : null;
}

function serveStatic(webRoot: string | null, req: IncomingMessage, res: ServerResponse, pathname: string): void {
  if (req.method !== "GET" && req.method !== "HEAD") {
    res.writeHead(405, { ...SECURITY_HEADERS, allow: "GET, HEAD" }).end();
    return;
  }
  const file = webRoot ? staticFile(webRoot, pathname) : null;
  let size = 0;
  try {
    size = file ? statSync(file).size : 0;
  } catch {
    /* index.html missing: the app isn't built */
  }
  if (!file || (!size && file.endsWith("index.html"))) {
    const body = webRoot ? "Not found.\n" : "The web app isn't built into this install; /mcp is served.\n";
    res.writeHead(404, { ...SECURITY_HEADERS, "content-type": "text/plain; charset=utf-8" }).end(body);
    return;
  }
  res.writeHead(200, {
    ...SECURITY_HEADERS,
    "content-type": TYPES[extname(file)] ?? "application/octet-stream",
    "content-length": String(size),
    // Hashed asset names can be cached; the index must not be, or a new build wouldn't load, nor the
    // home screen's manifest, whose address never changes.
    "cache-control": /[\\/](index\.html|app\.json)$/.test(file) ? "no-store" : "max-age=31536000, immutable",
  });
  if (req.method === "HEAD") res.end();
  else createReadStream(file).pipe(res);
}

export async function startServer(opts: ServeOptions | ReposServeOptions): Promise<Serving> {
  const hosts: readonly RepoHost[] = "repos" in opts ? opts.repos : [fixedRepo(repoName(opts.root), opts)];
  const byName = new Map<string, RepoHost>();
  for (const h of hosts) {
    if (byName.has(h.name)) throw new Error(`two repositories are named ${h.name}`);
    byName.set(h.name, h);
  }
  // Every started repo's audit log hears of pairing: the token reaches each of them.
  const targets = (): AuditTarget[] => hosts.map((h) => h.started()).filter((s): s is Started => s !== null);
  const team = opts.team;
  // Whether macOS holds the port, where the unit said it would: told only to who has the token.
  const held = opts.socketOnStdin ? isOwnSocket(0, opts.port) : null;
  const portHeld = held === null ? {} : { port_held: held };
  let rules: AccessRules = { port: opts.port, token: opts.token, extensions: opts.extensions, ...(team ? { team: { origin: team.config.origin, host: team.config.host } } : {}) };
  const pairings = new Pairings({
    token: opts.token,
    label: opts.pairing?.label ?? (() => hosts.map((h) => h.name)),
    port: () => rules.port,
    ask: opts.pairing?.ask,
    onStep: (step, origin) =>
      void recordStep(targets(), step, origin).catch((err: unknown) => opts.log?.(`couldn't record the pairing step ${step}: ${(err as Error).message}`)),
  });

  const codes = new ConnectCodes();

  const unknownRepo = (res: ServerResponse, repo: string) =>
    json(res, 404, { error: { code: "unknown_repo", message: `no repository named ${/^[a-z0-9-]{1,40}$/.test(repo) ? repo : "that"} on this server` } });

  /**
   * A repo's MCP route: the repo named, or with none the only one; started, or why not. In team
   * mode only a named repo, since a person may see one of several, and one the person can't
   * access answers as a name that doesn't exist.
   */
  async function mcp(repo: string | null, req: IncomingMessage, res: ServerResponse, person: Person | null): Promise<void> {
    const host = repo === null ? (hosts.length === 1 && !team ? hosts[0] : undefined) : byName.get(repo);
    if (!host && repo === null) return json(res, 404, { error: { code: "choose_repo", message: "this server serves several repositories: use /r/<name>/mcp" } });
    if (!host) return unknownRepo(res, repo!);
    if (team) {
      // GitHub not answering fails closed: a 503 that names nothing, never the session.
      const access = person ? await team.access(person, host.name).catch((err: unknown) => (opts.log?.(`couldn't check a person's access to ${host.name}: ${(err as Error).message}`), "failed" as const)) : null;
      if (access === "failed") return json(res, 503, { error: { code: "unavailable", message: "couldn't check your access on GitHub; try again in a moment" } });
      if (!access) return unknownRepo(res, host.name);
    }
    const r = await host.ready();
    if ("unavailable" in r) return json(res, 503, { error: { code: "unavailable", message: `${host.name} isn't available: ${r.unavailable}` } });
    return r.sessions.handle(req, res, person ?? undefined);
  }

  /** Each repo's state, once those due a try have had it (or REPOS_WAIT_MS has passed). */
  async function repos(res: ServerResponse): Promise<void> {
    let timer: NodeJS.Timeout | undefined;
    const waited = new Promise<void>((done) => (timer = setTimeout(done, REPOS_WAIT_MS)));
    await Promise.race([Promise.all(hosts.map((h) => h.ready())), waited]);
    clearTimeout(timer);
    const list: RepoInfo[] = hosts.map((h) => h.info());
    json(res, 200, { repos: list, ...portHeld }, { "cache-control": "no-store" });
  }

  /** Each repo's state, as `/repos` answers the admin: today's answer, in team mode at /admin/repos. */
  async function allRepos(): Promise<RepoInfo[]> {
    let timer: NodeJS.Timeout | undefined;
    const waited = new Promise<void>((done) => (timer = setTimeout(done, REPOS_WAIT_MS)));
    await Promise.race([Promise.all(hosts.map((h) => h.ready())), waited]);
    clearTimeout(timer);
    return hosts.map((h) => h.info());
  }

  /**
   * A step of a token's life, in every started repo's log. A step that issues something waits
   * for repos still starting (a server just restarted), and with none started is refused: no
   * log could record it.
   */
  const recordTeam: TeamContext["step"] = async (step, who, by) => {
    if (FAILS_CLOSED.has(step) && !targets().length) await allRepos();
    const started = targets();
    if (!started.length && FAILS_CLOSED.has(step)) throw new Error("no repository has started, so no audit log can record it");
    await recordTeamStep(started.map((t) => t.audit), step, who, by);
  };

  const teamContext = (): TeamContext => ({
    config: team!.config,
    people: team!.people,
    rules: () => rules,
    repoNames: () => hosts.map((h) => h.name),
    access: team!.access,
    user: team!.user,
    guestRepos: team!.guestRepos,
    step: team!.step ?? recordTeam,
    closeTokens: async (ids) => {
      await Promise.all(hosts.map((h) => h.started()?.sessions.closeTokens(ids)));
    },
    securityHeaders: SECURITY_HEADERS,
    log: opts.log,
    bodyTimeoutMs: opts.pairBodyTimeoutMs,
  });

  async function api(route: ApiRoute, req: IncomingMessage, res: ServerResponse, pathname: string, person: Person | null): Promise<void> {
    if (route.kind === "mcp") return mcp(route.repo, req, res, person);
    if (route.kind === "me") return handleMe(req, res, pathname, teamContext(), person!);
    if (route.kind === "admin") return handleAdmin(req, res, pathname, teamContext(), async () => ({ repos: await allRepos(), ...portHeld }));
    if (route.kind === "repos") {
      if (req.method !== "GET") return json(res, 405, { error: { code: "method_not_allowed", message: "use GET" } }, { allow: "GET" });
      if (person) {
        // A person's repos: only those GitHub gives them access to, with that access.
        const mine = new Map((await reposFor(teamContext(), person)).map((r) => [r.name, r.access]));
        const list = hosts.filter((h) => mine.has(h.name)).map((h) => {
          const i = h.info();
          return { name: i.name, state: i.state, access: mine.get(h.name)!, ...(i.reason ? { reason: i.reason } : {}) };
        });
        return json(res, 200, { repos: list }, { "cache-control": "no-store" });
      }
      return repos(res);
    }
    if (req.method !== "POST") return json(res, 405, { error: { code: "method_not_allowed", message: "use POST" } }, { allow: "POST" });
    req.resume(); // a body, if any, is nobody's
    opts.log?.("issued a link for docsworth open");
    return json(res, 200, { code: codes.issue(), expires_in: CODE_TTL_MS / 1000 }, { "cache-control": "no-store" });
  }

  const server = createServer((req, res) => {
    const pathname = new URL(req.url ?? "/", "http://localhost").pathname;
    // Team mode has no pairing and no single-use links: people connect by invite, and there may be
    // no one at the server to click a dialog. /pair/prove stays, for the CLI's proof.
    if (team && (pathname === "/connect" || pathname === "/connect/issue" || (isPairPath(pathname) && pathname !== "/pair/prove"))) {
      res.writeHead(404, { ...SECURITY_HEADERS, "cache-control": "no-store", "content-type": "application/json", connection: "close" });
      res.end(JSON.stringify({ error: { code: "team_mode", message: "this server connects people by invite: ask its admin for a link" } }));
      return;
    }
    if (team && pathname === "/invite/claim") {
      handleClaim(req, res, teamContext()).catch((err: unknown) => {
        opts.log?.(`invite claim failed: ${(err as Error).message}`);
        if (!res.headersSent) res.writeHead(500, { ...SECURITY_HEADERS, "cache-control": "no-store", "content-type": "application/json" });
        res.end(JSON.stringify({ error: { code: "internal", message: "internal error" } }));
      });
      return;
    }
    if (pathname === "/connect") {
      const ctx = { codes, token: opts.token, rules: () => rules, securityHeaders: SECURITY_HEADERS, log: opts.log, bodyTimeoutMs: opts.pairBodyTimeoutMs };
      handleConnect(req, res, ctx).catch((err: unknown) => {
        opts.log?.(`connect request failed: ${(err as Error).message}`);
        if (!res.headersSent) res.writeHead(500, { ...SECURITY_HEADERS, "cache-control": "no-store", "content-type": "application/json" });
        res.end(JSON.stringify({ error: { code: "internal", message: "internal error" } }));
      });
      return;
    }
    if (isPairPath(pathname)) {
      const ctx = { pairings, token: opts.token, port: () => rules.port, rules: () => rules, targets, securityHeaders: SECURITY_HEADERS, log: opts.log, bodyTimeoutMs: opts.pairBodyTimeoutMs };
      handlePair(req, res, pathname, ctx).catch((err: unknown) => {
        opts.log?.(`pairing request failed: ${(err as Error).message}`);
        if (!res.headersSent) res.writeHead(500, { ...SECURITY_HEADERS, "cache-control": "no-store", "content-type": "application/json" });
        res.end(JSON.stringify({ error: { code: "internal", message: "internal error" } }));
      });
      return;
    }
    const origin = checkOrigin(req, rules);
    if (!origin.ok) return refuse(res, origin);
    // Which connect screen the app shows: needs no token, and says nothing else.
    if (pathname === "/mode") {
      if (req.method !== "GET") return void res.writeHead(405, { ...SECURITY_HEADERS, allow: "GET" }).end();
      return json(res, 200, { mode: team ? "team" : "local" }, { ...SECURITY_HEADERS, "cache-control": "no-store" });
    }
    const route = apiRoute(pathname, Boolean(team));
    if (!route) return serveStatic(opts.webRoot, req, res, pathname);

    const cors = origin.cors ? corsHeaders(origin.cors) : {};
    // A preflight can't carry the token; Host and Origin were checked above.
    if (req.method === "OPTIONS") {
      res.writeHead(204, { ...SECURITY_HEADERS, ...cors }).end();
      return;
    }
    // In team mode the admin's routes take the server token, and only when the request doesn't
    // name the team origin; everything else takes a person's token, never the server's.
    let person: Person | null = null;
    if (team && route.kind !== "admin") {
      const bearer = /^Bearer (\S+)$/.exec(req.headers.authorization ?? "")?.[1];
      let who: Check;
      try {
        who = team.people.check(bearer);
      } catch (err) {
        // A token's day of use, or its expiry, that the disk refused: no answer for it, but the
        // server stays up for everyone else.
        opts.log?.(`couldn't save the team's people file: ${(err as Error).message}`);
        return json(res, 503, { error: { code: "unavailable", message: "the server couldn't save its record of this token; try again in a moment" } }, { ...SECURITY_HEADERS, ...cors, "cache-control": "no-store" });
      }
      if (!who.ok && who.code === "token_expired")
        void teamContext()
          .step("expired", who.person, "server")
          .catch((err: unknown) => opts.log?.(`couldn't record an expired token: ${(err as Error).message}`));
      if (!who.ok)
        return refuse(res, { ok: false, status: 401, message: who.code !== "token_expired" ? "a valid bearer token is required" : who.ended ? "your access as a guest has ended: ask for a new invite" : "this token went unused too long and has expired: ask for a new invite" }, cors, who.code);
      person = who.person;
    } else {
      if (team && namesTeamHost(req, rules)) return refuse(res, { ok: false, status: 403, message: "the admin's routes answer only on 127.0.0.1" }, cors);
      const auth = checkToken(req, rules);
      if (!auth.ok) return refuse(res, auth, cors);
    }
    // Merged into whatever the transport writes.
    for (const [k, v] of Object.entries({ ...SECURITY_HEADERS, ...cors, vary: "Origin" })) res.setHeader(k, v);
    api(route, req, res, pathname, person).catch((err: unknown) => {
      opts.log?.(`request failed: ${(err as Error).message}`);
      if (!res.headersSent) res.writeHead(500, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { code: "internal", message: "internal error" } }));
    });
  });

  await new Promise<void>((done, fail) => {
    server.once("error", fail);
    server.listen(held ? { fd: 0 } : { port: opts.port, host: "127.0.0.1" }, () => done());
  });
  if (held === false) opts.log?.(`macOS didn't hand over port ${opts.port}, so the service listens on it itself: \`docsworth service status\` says what gives it back`);
  // With port 0 (tests), the Host check needs the port the OS picked.
  const port = (server.address() as AddressInfo).port;
  rules = { ...rules, port };
  // Listening first: the app and `docsworth service install` see each repo's state as it starts.
  for (const h of hosts) h.begin?.();
  return {
    server,
    get sessions() {
      const first = hosts[0]?.started();
      if (!first) throw new Error("the first repository hasn't started");
      return first.sessions;
    },
    hosts,
    port,
    url: `http://127.0.0.1:${port}/#t=${opts.token}`,
    connectLink: () => `http://127.0.0.1:${port}/#c=${codes.issue()}`,
    async close() {
      pairings.close(); // closes any dialog still open
      await Promise.all(hosts.map((h) => h.close()));
      // Stop listening, then drop what is still open (a tab's event stream, a call still
      // arriving): close() alone waits for every connection to finish, so Ctrl-C would hang.
      const closed = new Promise<void>((done) => server.close(() => done()));
      server.closeAllConnections();
      await closed;
    },
  };
}
