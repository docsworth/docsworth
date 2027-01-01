import { execFileSync, spawn } from "node:child_process";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { createServer as createHttpsServer, request as httpsRequest, type Server as HttpsServer } from "node:https";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import type { Identity } from "../src/core/acl.js";
import { ManagedRepo, type RepoHost, type Stoppable } from "../src/core/serve/repo-host.js";
import { startServer, type TeamServer } from "../src/core/serve/server.js";
import { SessionTable } from "../src/core/serve/sessions.js";
import { ServiceClient, waitForServer } from "../src/core/service/client.js";
import * as service from "../src/core/service/commands.js";
import { type ManagerState, ServiceError, type ServiceManager } from "../src/core/service/manager.js";
import { serviceStateDir } from "../src/core/service/paths.js";
import { addRepo, readRegistry, setPort, type TeamConfig } from "../src/core/service/registry.js";
import { launchdPlist } from "../src/core/service/unit.js";
import { loadToken } from "../src/core/serve/token.js";
import { PeopleStore } from "../src/core/team/people.js";
import type { RepoAccess, StepSubject, TeamStep } from "../src/core/team/routes.js";
import { FakeGitHub } from "./fake-github.js";
import { acmeOnGitHub, copyAcme, fixedIdentity, makeRepo, NOW, page } from "./helpers.js";

// The CLI in team mode (R5, R6, R11, R12, R14): `service invite | people | revoke`, and what
// `status`, `install` and `open` do there. The real ServiceClient talks to a team server in this
// process, and through an HTTPS front, as tailscale serve or Caddy would be, with a certificate
// openssl makes here (on macOS and CI's Ubuntu it's there: without it these fail, not skip).

const SERVER_TOKEN = "s".repeat(43);
const OTHER_TOKEN = "o".repeat(43);

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

function tmp(prefix = "docsworth-svc-team-"): string {
  const d = mkdtempSync(join(tmpdir(), prefix));
  cleanups.push(() => rmSync(d, { recursive: true, force: true }));
  return d;
}

/** A certificate for localhost, and another the CLI is never told to trust. */
let cert: { key: string; cert: string };
let untrusted: { key: string; cert: string };
beforeAll(() => {
  const dir = mkdtempSync(join(tmpdir(), "docsworth-cert-"));
  try {
    const make = (name: string) => {
      execFileSync(
        "openssl",
        ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", join(dir, `${name}.key`), "-out", join(dir, `${name}.pem`), "-days", "2", "-subj", "/CN=localhost", "-addext", "subjectAltName=DNS:localhost"],
        { stdio: "ignore" },
      );
      return { key: readFileSync(join(dir, `${name}.key`), "utf8"), cert: readFileSync(join(dir, `${name}.pem`), "utf8") };
    };
    cert = make("front");
    untrusted = make("other");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

class FakeManager implements ServiceManager {
  readonly kind = "launchd";
  readonly name = "docsworth";
  readonly unitPath: string;
  readonly logs = "/h/Library/Logs/docsworth/docsworth.log";
  text: string | null = null;
  st: ManagerState = { installed: true, loaded: true, running: true, pid: 42 };
  constructor(dir: string) {
    this.unitPath = join(dir, "docsworth.plist");
  }
  render(spec: Parameters<ServiceManager["render"]>[0]) {
    return launchdPlist({ ...spec, name: this.name, log: this.logs });
  }
  install(text: string) {
    this.text = text;
  }
  restart() {}
  reload() {}
  uninstall() {
    return true;
  }
  state() {
    return this.st;
  }
  unitText() {
    return this.text;
  }
}

const SERVER_WHO: Identity = { mode: "github", login: "docsworth-bot", teams: new Set(), repoAccess: true, canWrite: true };

/** A repo; with `warnings`, a team-mode one whose server account can't list some teams. */
function host(name: string, warnings?: string[]): RepoHost {
  const repo = makeRepo({ "knowledge/index.md": page({ id: "index", title: `${name} index` }) });
  cleanups.push(repo.cleanup);
  return new ManagedRepo(name, {
    start: async (): Promise<Stoppable> => {
      const sessions = new SessionTable({ root: repo.root, identity: fixedIdentity(SERVER_WHO), who: SERVER_WHO, audit: null, includeQueries: false, now: () => NOW, log: () => {} });
      const team = warnings ? { team: { repo: `acme/${name}`, takesGuests: () => false, warnings: () => warnings, access: async () => null, user: async () => null } } : {};
      return { sessions, who: SERVER_WHO, audit: null, ...team, stop: () => sessions.close() };
    },
  });
}

/** GitHub as these tests have it: alice writes alpha, bob reads both, carol reads neither. */
const USERS: Record<string, number> = { alice: 101, bob: 202, carol: 303 };
const ACCESS: Record<number, Record<string, RepoAccess>> = { 101: { alpha: "write" }, 202: { alpha: "read", beta: "read" } };

/** A team server on 127.0.0.1, answering for `origin`. */
async function teamServer(origin: string, token = SERVER_TOKEN, warnings?: Record<string, string[]>) {
  const u = new URL(origin);
  const config: TeamConfig = { origin, host: u.host, tokenIdleDays: 90, inviteHours: 24 };
  const people = new PeopleStore(tmp("docsworth-people-"), { idleDays: 90 });
  const steps: [TeamStep, StepSubject][] = [];
  const team: TeamServer = {
    config,
    people,
    // Alpha takes guests, and beta doesn't.
    access: async (who, repo) => (who.guest ? (repo === "alpha" && people.letInNow(who.guest.id) ? "read" : null) : (ACCESS[who.userId]?.[repo] ?? null)),
    guestRepos: async () => ["alpha", "beta"].map((name) => ({ name, repo: `acme/${name}`, takes: name === "alpha" })),
    user: async (login) => (USERS[login.toLowerCase()] ? { id: USERS[login.toLowerCase()]!, login: login.toLowerCase() } : null),
    step: async (step, who) => void steps.push([step, who]),
  };
  const s = await startServer({ repos: ["alpha", "beta"].map((n) => host(n, warnings?.[n])), port: 0, token, extensions: new Set(), webRoot: null, log: () => {}, team });
  cleanups.push(() => s.close());
  return { port: s.port, people, steps };
}

type FrontKind = "forwards" | "refuses";

/** An HTTPS front on 127.0.0.1 that forwards everything to `target()` (Host kept), or answers 502 itself. */
async function front(kind: FrontKind, target: () => number, keys = cert): Promise<number> {
  const server: HttpsServer = createHttpsServer(keys, (req, res) => {
    if (kind === "refuses") return void res.writeHead(502, { "content-type": "text/plain" }).end("Bad Gateway\n");
    const out = httpRequest({ host: "127.0.0.1", port: target(), method: req.method, path: req.url, headers: req.headers }, (r) => {
      res.writeHead(r.statusCode ?? 502, r.headers);
      r.pipe(res);
    });
    out.on("error", () => res.writeHead(502).end());
    req.pipe(out);
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", () => done()));
  cleanups.push(() => new Promise<void>((done) => (server.closeAllConnections(), server.close(() => done()))));
  return (server.address() as AddressInfo).port;
}

/** A port nothing listens on. */
async function closedPort(): Promise<number> {
  const s = createHttpsServer(cert);
  await new Promise<void>((done) => s.listen(0, "127.0.0.1", () => done()));
  const port = (s.address() as AddressInfo).port;
  await new Promise<void>((done) => s.close(() => done()));
  return port;
}

interface Setup {
  front?: FrontKind | "none" | "other-server" | "untrusted";
  team?: boolean;
  /** Per repo: the teams its server account can't list. */
  warnings?: Record<string, string[]>;
}

/**
 * The registry (two repos, a team section unless `team: false`), a team server, its front, and
 * the commands' deps with the real client, trusting the front's certificate.
 */
async function setup(opts: Setup = {}) {
  const kind = opts.front ?? "forwards";
  let serverPort = 0;
  let otherPort = 0;
  const frontPort =
    kind === "none"
      ? await closedPort()
      : await front(kind === "refuses" ? "refuses" : "forwards", () => (kind === "other-server" ? otherPort : serverPort), kind === "untrusted" ? untrusted : cert);
  const origin = `https://localhost:${frontPort}`;
  const server = await teamServer(origin, SERVER_TOKEN, opts.warnings);
  serverPort = server.port;
  if (kind === "other-server") otherPort = (await teamServer(origin, OTHER_TOKEN)).port;

  const dir = tmp();
  const env = { HOME: dir, XDG_CONFIG_HOME: join(dir, "config"), XDG_STATE_HOME: join(dir, "state"), PATH: "/usr/bin:/bin" };
  for (const name of ["alpha", "beta"]) {
    const a = copyAcme();
    cleanups.push(a.cleanup);
    addRepo(a.root, { env, name });
  }
  setPort(serverPort, env);
  mkdirSync(serviceStateDir(env), { recursive: true }); // the service has run here
  if (opts.team !== false) appendFileSync(readRegistry(env).file, `team:\n  origin: ${origin}\n`);

  const out: string[] = [];
  const opened: string[] = [];
  const m = new FakeManager(dir);
  mkdirSync(join(dir, "dist"));
  writeFileSync(join(dir, "dist/cli.js"), "");
  const d: service.ServiceDeps = {
    env,
    platform: "darwin",
    manager: () => m,
    self: { node: process.execPath, cli: join(dir, "dist/cli.js"), built: true },
    token: () => {
      mkdirSync(serviceStateDir(env), { recursive: true });
      return SERVER_TOKEN;
    },
    client: (port, token) => new ServiceClient(port, token),
    teamClient: (port, token, team) => new ServiceClient(port, token, 5000, { team, ca: cert.cert }),
    wait: (port, token) => waitForServer(port, token, 5000),
    open: async (link) => (opened.push(link), "opened"),
    canOpen: true,
    signedOut: () => null,
    systemGit: () => true,
    cwd: dir,
    out: (line) => out.push(line),
  };
  return { d, env, out, opened, origin, frontPort, serverPort, ...server };
}

/** A refusal the CLI prints and exits 1 on, with exactly this message. */
async function refused(p: Promise<unknown>, message: string): Promise<void> {
  const err = await p.then(
    () => null,
    (e: unknown) => e,
  );
  expect(err).toBeInstanceOf(ServiceError);
  expect((err as Error).message).toBe(message);
}

/** Claims an invite link through the front, as the web app would: the person's token. */
function claim(link: string, origin: string): Promise<{ status: number; json: Record<string, any> }> {
  const code = /#i=([A-Za-z0-9_-]{22})$/.exec(link)![1]!;
  return through(origin, "/invite/claim", { code, client: "web", label: "Chrome on macOS" });
}

/** A request through the front, from the team origin's own page. */
function through(origin: string, path: string, body?: unknown, token?: string): Promise<{ status: number; json: Record<string, any> }> {
  const u = new URL(origin);
  const headers: Record<string, string> = { origin };
  if (token) headers.authorization = `Bearer ${token}`;
  const text = body === undefined ? undefined : JSON.stringify(body);
  if (text) headers["content-type"] = "application/json";
  return new Promise((done, fail) => {
    const req = httpsRequest({ host: "localhost", port: Number(u.port), method: text ? "POST" : "GET", path, headers, ca: cert.cert }, (res) => {
      let t = "";
      res.on("data", (c: Buffer) => (t += c));
      res.on("end", () => {
        let json: Record<string, any> = {};
        try {
          json = JSON.parse(t);
        } catch {
          /* not JSON */
        }
        done({ status: res.statusCode!, json });
      });
    });
    req.on("error", fail);
    req.end(text);
  });
}

describe("service status in team mode (R5, R14)", () => {
  it("reads every repo at /admin/repos, and passes when the team origin reaches this server over HTTPS", async () => {
    const t = await setup();
    expect(await service.status(t.d)).toBe(0);
    expect(t.out).toContain(`  answering: http://127.0.0.1:${t.serverPort}/ (it proved it holds the token)`);
    expect(t.out).toContain(`  team: ${t.origin}: it reaches this server over HTTPS`);
    expect(t.out.filter((l) => /^ {2}(alpha|beta) +ready/.test(l))).toHaveLength(2);
  });

  it("names a team a repo's server account can't list, under the repo, and fails while it stands (R18)", async () => {
    const why = "the server's account can't list @acme/security (a secret team it isn't on, or one that doesn't exist), so its pages are hidden from everyone";
    const t = await setup({ warnings: { beta: [why] } });
    expect(await service.status(t.d)).toBe(1);
    const at = t.out.findIndex((l) => /^ {2}beta +ready/.test(l));
    // Under the repo's line, past its name's column (alpha's five letters).
    expect(t.out[at + 1]).toBe(`${" ".repeat(9)}warning: ${why}`);
    expect(t.out.filter((l) => l.includes("warning: the server's account"))).toHaveLength(1);
  });

  it("fails, saying what answered instead, when the front answers itself", async () => {
    const t = await setup({ front: "refuses" });
    expect(await service.status(t.d)).toBe(1);
    expect(t.out).toContain(`  team: ${t.origin}: it answered 502, not as this server: the front should forward ${t.origin} to http://127.0.0.1:${t.serverPort}`);
  });

  it("fails when the front forwards to another Docsworth server", async () => {
    const t = await setup({ front: "other-server" });
    expect(await service.status(t.d)).toBe(1);
    expect(t.out).toContain(`  team: ${t.origin}: a Docsworth server answers there, but not this one on port ${t.serverPort}: the front forwards somewhere else`);
  });

  it("fails when nothing answers at the team origin, or its certificate isn't trusted", async () => {
    const none = await setup({ front: "none" });
    expect(await service.status(none.d)).toBe(1);
    expect(none.out.find((l) => l.startsWith("  team: "))).toMatch(new RegExp(`^  team: ${none.origin}: couldn't reach it over HTTPS: (connect ECONNREFUSED ::1:${none.frontPort}; )?connect ECONNREFUSED 127\\.0\\.0\\.1:${none.frontPort}$`));
    const odd = await setup({ front: "untrusted" });
    expect(await service.status(odd.d)).toBe(1);
    // Newer Node adds a hint after the reason.
    expect(odd.out.find((l) => l.startsWith("  team: "))).toMatch(new RegExp(`^  team: ${odd.origin}: couldn't reach it over HTTPS: self-signed certificate(;|$)`));
  });
});

describe("service install in team mode (R5, R14)", () => {
  it("waits for the server, lists every repo, checks the front, and opens no browser (people connect by invite)", async () => {
    const t = await setup();
    expect(await service.install(t.d, [], { open: true })).toBe(0);
    expect(t.out).toContain(`serving 2 of 2 repos at http://127.0.0.1:${t.serverPort}/`);
    expect(t.out).toContain(`for the team at ${t.origin}: it reaches this server over HTTPS`);
    expect(t.out.at(-1)).toBe("this service connects people by invite: `docsworth service invite <login>` makes a link, for you too");
    expect(t.opened).toEqual([]);
  });

  it("still installs when the front isn't set up yet, saying so", async () => {
    const t = await setup({ front: "refuses" });
    expect(await service.install(t.d, [], { open: false })).toBe(0);
    expect(t.out).toContain(`for the team at ${t.origin}: not reaching this server yet: it answered 502, not as this server: the front should forward ${t.origin} to http://127.0.0.1:${t.serverPort}`);
  });
});

describe("docsworth open in team mode (R14)", () => {
  it("says to use an invite, and asks the server for no code", async () => {
    const t = await setup();
    await refused(service.open(t.d), "this service connects people by invite: `docsworth service invite <login>` makes a link, for you too");
    expect(t.opened).toEqual([]);
  });
});

describe("service invite (R6)", () => {
  it("prints a link for the person, what they can reach and until when; it connects them through the front once", async () => {
    const t = await setup();
    expect(await service.invite(t.d, "Alice")).toBe(0);
    const link = /: (https:\/\/\S+)$/.exec(t.out[0]!)?.[1];
    expect(t.out[0]).toBe(`an invite for @alice, who can write alpha: ${link}`);
    expect(link).toMatch(new RegExp(`^${t.origin}/#i=[A-Za-z0-9_-]{22}$`));
    expect(t.out[1]).toMatch(/^it works once, until \d{4}-\d\d-\d\d \d\d:\d\d UTC; send it to @alice alone\. Another invite for them replaces it$/);
    const until = Date.parse(t.out[1]!.slice(21, 37).replace(" ", "T") + ":00Z");
    expect(until - Date.now()).toBeGreaterThan(23.9 * 3_600_000);
    expect(until - Date.now()).toBeLessThanOrEqual(24 * 3_600_000);
    const first = await claim(link!, t.origin);
    expect([first.status, first.json.login]).toEqual([200, "alice"]);
    expect((await claim(link!, t.origin)).status).toBe(404);
  });

  it("lists read and write separately, and takes --expires in minutes, hours or days up to 7", async () => {
    const t = await setup();
    await service.invite(t.d, "bob", { expires: "30m" });
    expect(t.out[0]).toMatch(/^an invite for @bob, who can read alpha and beta: https:/);
    const until = Date.parse(t.out[1]!.slice(21, 37).replace(" ", "T") + ":00Z");
    expect(until - Date.now()).toBeLessThanOrEqual(30 * 60_000);
    expect(until - Date.now()).toBeGreaterThan(28 * 60_000);
    for (const bad of ["8d", "169h", "0h", "2w", "1.5h", ""])
      await refused(service.invite(t.d, "bob", { expires: bad }), "--expires takes how long the link works, at most 7 days: 30m, 24h or 7d, say");
  });

  it("refuses a login GitHub doesn't know, and one with no access to any repo here, in the server's words", async () => {
    const t = await setup();
    await refused(service.invite(t.d, "nobody"), "GitHub has no user named nobody");
    await refused(service.invite(t.d, "carol"), "GitHub gives @carol no access to any repository this server serves: give them read access to one first");
    expect(t.people.list().invites).toEqual([]);
  });
});

describe("service people (R11)", () => {
  it("lists each person, their repos, clients and outstanding invite, and never a secret", async () => {
    const t = await setup();
    await service.invite(t.d, "alice");
    const link = /: (https:\/\/\S+)$/.exec(t.out[0]!)![1]!;
    const { json } = await claim(link, t.origin);
    await service.invite(t.d, "bob");
    t.out.length = 0;
    expect(await service.people(t.d)).toBe(0);
    const id = t.people.list().tokens[0]!.id;
    const day = new Date().toISOString().slice(0, 10);
    expect(t.out).toEqual([
      "@alice (GitHub id 101): writes alpha",
      `  ${id}  web        Chrome on macOS  connected ${day}, last used ${day}`,
      "@bob (GitHub id 202): reads alpha and beta",
      expect.stringMatching(/^ {2}an invite, until \d{4}-\d\d-\d\d \d\d:\d\d UTC$/),
    ]);
    expect(t.out.join("\n")).not.toContain(json.token.slice(-43));
  });

  it("marks a person GitHub now gives no access, and says when nobody is listed", async () => {
    const t = await setup();
    expect(await service.people(t.d)).toBe(0);
    expect(t.out).toEqual(["nobody is connected or invited: `docsworth service invite <login>`"]);
    t.out.length = 0;
    t.people.invite({ userId: 303, login: "carol", ttlMs: 3_600_000, issuedBy: "admin" });
    await service.people(t.d);
    expect(t.out[0]).toBe("@carol (GitHub id 303): no access now: GitHub gives them none on this server's repos");
  });
});

describe("service revoke (R12)", () => {
  it("revokes a person's tokens and invite by login: their next request is refused", async () => {
    const t = await setup();
    await service.invite(t.d, "bob");
    const { json } = await claim(/: (https:\/\/\S+)$/.exec(t.out[0]!)![1]!, t.origin);
    expect((await through(t.origin, "/me", undefined, json.token)).status).toBe(200);
    await service.invite(t.d, "bob"); // outstanding again
    t.out.length = 0;
    expect(await service.revoke(t.d, "bob")).toBe(0);
    const id = /^revoked bob: 1 token \(([A-Za-z0-9_-]{12})\) and any invite outstanding; their sessions are closed$/.exec(t.out[0]!)?.[1];
    expect(id).toBeDefined();
    expect((await through(t.origin, "/me", undefined, json.token)).status).toBe(401);
    expect(t.people.list()).toEqual({ tokens: [], invites: [] });
  });

  it("revokes one client by token id, with what it connected, and says how to revoke the person", async () => {
    const t = await setup();
    await service.invite(t.d, "alice");
    const { json } = await claim(/: (https:\/\/\S+)$/.exec(t.out[0]!)![1]!, t.origin);
    const id = t.people.list().tokens[0]!.id;
    t.out.length = 0;
    expect(await service.revoke(t.d, id)).toBe(0);
    expect(t.out).toEqual([
      `revoked ${id}: 1 token (${id}) and any invite outstanding; their sessions are closed`,
      "if more than this client may be exposed, revoke the person (`docsworth service revoke <login>`) and invite them again",
    ]);
    expect((await through(t.origin, "/me", undefined, json.token)).status).toBe(401);
  });

  it("says an invite alone was revoked, and refuses a name with neither token nor invite", async () => {
    const t = await setup();
    await service.invite(t.d, "bob");
    t.out.length = 0;
    expect(await service.revoke(t.d, "bob")).toBe(0);
    expect(t.out).toEqual(["revoked bob's outstanding invite; no client of theirs was connected"]);
    await refused(service.revoke(t.d, "carol"), "no token, and no person with a token or an invite, is named that");
  });
});

describe("the team commands outside team mode (R31)", () => {
  it("refuse, saying how to turn team mode on", async () => {
    const t = await setup({ team: false });
    const why = `this is for team mode: give the registry (${readRegistry(t.env).file}) a team section with the https:// address people reach this server at, like \`team: { origin: https://docs.example.com }\``;
    await refused(service.invite(t.d, "alice"), why);
    await refused(service.people(t.d), why);
    await refused(service.revoke(t.d, "alice"), why);
  });
});

describe("service run with a team registry (R2, R15–R23)", () => {
  /** An MCP call through the front, as a person's browser makes it: its answer, and the session it names. */
  function mcpThrough(origin: string, path: string, body: unknown, token: string, session?: string): Promise<{ status: number; json: Record<string, any>; session: string | undefined }> {
    const u = new URL(origin);
    const text = JSON.stringify(body);
    const headers: Record<string, string> = {
      origin,
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": "2025-06-18",
      ...(session ? { "mcp-session-id": session } : {}),
    };
    return new Promise((done, fail) => {
      const req = httpsRequest({ host: "localhost", port: Number(u.port), method: "POST", path, headers, ca: cert.cert }, (res) => {
        let t = "";
        res.on("data", (c: Buffer) => (t += c));
        res.on("end", () => {
          let json: Record<string, any> = {};
          try {
            json = JSON.parse(t);
          } catch {
            /* none: a notification's 202 */
          }
          done({ status: res.statusCode!, json, session: res.headers["mcp-session-id"] as string | undefined });
        });
      });
      req.on("error", fail);
      req.end(text);
    });
  }

  /** A person's MCP session on a repo, through the front; `call` answers a tool's structured content. */
  async function sessionOf(origin: string, repo: string, token: string) {
    const init = await mcpThrough(origin, `/r/${repo}/mcp`, { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } } }, token);
    if (init.status !== 200 || !init.session) throw new Error(`the session was refused: ${init.status} ${JSON.stringify(init.json)}`);
    await mcpThrough(origin, `/r/${repo}/mcp`, { jsonrpc: "2.0", method: "notifications/initialized" }, token, init.session);
    let id = 1;
    const call = async (name: string, args: Record<string, unknown>) => {
      const r = await mcpThrough(origin, `/r/${repo}/mcp`, { jsonrpc: "2.0", id: ++id, method: "tools/call", params: { name, arguments: args } }, token, init.session);
      return r.json.result?.structuredContent as Record<string, any>;
    };
    return { call };
  }

  it("serves each person by invite, through an HTTPS front, as GitHub gives them the repo, and writes as the server's account", async () => {
    const acme = acmeOnGitHub();
    cleanups.push(acme.cleanup);
    const gh = new FakeGitHub(
      "acme/knowledge",
      "acme",
      {
        docsbot: { login: "docsbot", teams: [], push: true },
        alice: { login: "alice", teams: ["platform"], push: true, id: 501 },
        sam: { login: "sam", teams: ["security"], push: false, id: 502 },
        carol: { login: "carol", teams: ["platform"], push: false, access: false, id: 503 },
      },
      acme.root,
    );
    const api = await gh.listen();
    cleanups.push(() => gh.close());
    // gh, as the service asks it for the repo's token: the server's account's.
    const dir = tmp();
    mkdirSync(join(dir, "bin"));
    writeFileSync(join(dir, "bin/gh"), '#!/bin/sh\nif [ "$1 $2" = "auth token" ]; then echo docsbot; exit 0; fi\nexit 1\n', { mode: 0o755 });
    const env = { PATH: `${join(dir, "bin")}:/usr/bin:/bin`, HOME: dir, XDG_CONFIG_HOME: join(dir, "config"), XDG_STATE_HOME: join(dir, "state"), DOCSWORTH_GITHUB_API_URL: api, BROWSER: "none" };
    let servicePort = 0;
    const frontPort = await front("forwards", () => servicePort);
    const origin = `https://localhost:${frontPort}`;
    addRepo(acme.root, { env, name: "alpha" });
    appendFileSync(readRegistry(env).file, `team:\n  origin: ${origin}\n`);

    const cli = ["--import", import.meta.resolve("tsx"), join(process.cwd(), "src/cli.ts"), "service", "run", "--port", "0"];
    const child = spawn(process.execPath, cli, { env, stdio: ["ignore", "ignore", "pipe"] });
    cleanups.push(() => new Promise<void>((done) => (child.exitCode !== null ? done() : (child.once("exit", () => done()), child.kill("SIGTERM")))));
    let log = "";
    await new Promise<void>((done, fail) => {
      const timer = setTimeout(() => fail(new Error(`service run didn't start: ${log}`)), 30_000);
      child.stderr!.on("data", (c: Buffer) => {
        log += c;
        const m = /serving 1 repo at http:\/\/127\.0\.0\.1:(\d+)\/, for people at (\S+)/.exec(log);
        if (m && /alpha: ready \(github as docsbot\)/.test(log)) {
          clearTimeout(timer);
          servicePort = Number(m[1]);
          expect(m[2]).toBe(origin);
          done();
        }
      });
      child.once("exit", (code) => fail(new Error(`service run exited ${code}: ${log}`)));
    });

    // The admin invites alice; her browser claims the link through the front.
    const admin = new ServiceClient(servicePort, loadToken(serviceStateDir(env)), 5000, { team: readRegistry(env).team!, ca: cert.cert });
    const invited = await admin.invite("alice");
    expect(invited.repos).toEqual([{ name: "alpha", access: "write" }]);
    const claimed = await claim(invited.link, origin);
    expect(claimed.status).toBe(200);
    const alice = await sessionOf(origin, "alpha", claimed.json.token);
    expect((await alice.call("read", { id: "rb-deploy-prod" })).id).toBe("rb-deploy-prod");
    expect((await alice.call("read", { id: "pol-secrets" })).error?.code).toBe("not_found");

    // Her edit is the server's account's PR, crediting her, and hers to add to.
    const opened = await alice.call("propose_edit", { id: "rb-deploy-prod", append: "Soak longer.", reason: "r" });
    const pr = gh.pulls.find((p) => p.number === opened.pr_number)!;
    expect(pr.user).toBe("docsbot");
    expect(gh.commits.get(gh.heads.get(opened.branch)!)!.message.endsWith("\n\nCo-authored-by: alice <501+alice@users.noreply.github.com>")).toBe(true);
    expect((await alice.call("propose_edit", { id: "rb-deploy-prod", pr_number: opened.pr_number, append: "And more.", reason: "r" })).updated).toBe(true);

    // Sam reads security's pages and not platform's own; with no push, sam's writes are refused.
    const samLink = await admin.invite("sam");
    const sam = await sessionOf(origin, "alpha", (await claim(samLink.link, origin)).json.token);
    expect((await sam.call("read", { id: "pol-secrets" })).id).toBe("pol-secrets");
    expect((await sam.call("propose_edit", { id: "rb-deploy-prod", pr_number: opened.pr_number, append: "x", reason: "r" })).error).toEqual({ code: "forbidden", message: "@sam has no push access to acme/knowledge" });

    // Carol has no access: no invite, and the repo is no name she can reach.
    await expect(admin.invite("carol")).rejects.toThrow("GitHub gives @carol no access to any repository this server serves: give them read access to one first");

    // The checkout's config comes to name another repository: nobody is served until a restart.
    const cfg = join(acme.root, ".knowledge/config.yaml");
    writeFileSync(cfg, readFileSync(cfg, "utf8").replace("repo: acme/knowledge", "repo: acme/elsewhere-entirely"));
    const later = new Date(Date.now() + 5_000);
    utimesSync(cfg, later, later);
    expect(await alice.call("read", { id: "rb-deploy-prod" })).toMatchObject({
      error: { code: "unavailable", message: expect.stringContaining("now names acme/elsewhere-entirely in acme, not acme/knowledge in acme") },
    });
    expect(gh.violations).toEqual([]);
  }, 120_000); // a real service run: start, invite, claim and MCP calls through the front
});

describe("guests, by name", () => {
  const LINK = /https:\/\/localhost:\d+\/#i=[A-Za-z0-9_-]{22}/;
  const day = (ms: number) => new Date(ms).toISOString().slice(0, 10);
  const DAY = 86_400_000;

  it("are invited, renewed, listed and revoked, each saying what it did", async () => {
    const t = await setup();
    expect(await service.invite(t.d, undefined, { guest: "Sam Lee", days: "30" })).toBe(0);
    const until = day(Date.now() + 30 * DAY);
    expect(t.out.map((l) => l.replace(LINK, "LINK"))).toEqual([
      "an invite for Sam Lee (guest), who can read the internal pages of alpha and comment on them: LINK",
      expect.stringMatching(/^it works once, until .* UTC; send it to them alone\. Another invite for them replaces it$/),
      `their access ends on ${until}; this command again renews it, and \`docsworth service revoke --guest "Sam Lee"\` ends it now`,
      "what they comment is kept in the repository under this name, for everyone who can read it",
    ]);
    const { json } = await claim(LINK.exec(t.out[0]!)![0], t.origin);
    expect(json).toMatchObject({ login: null, guest: "Sam Lee" });

    t.out.length = 0;
    expect(await service.invite(t.d, undefined, { guest: "sam lee", repo: ["alpha"], expires: "30m" })).toBe(0);
    expect(t.out[0]!.replace(LINK, "LINK")).toBe(`renewed Sam Lee (guest), a guest since ${day(Date.now())}, who can read the internal pages of alpha and comment on them. A link for another browser: LINK`);

    t.out.length = 0;
    await service.people(t.d);
    expect(t.out).toEqual([`Sam Lee (guest): reads alpha until ${day(Date.now() + 90 * DAY)}`, expect.stringMatching(/^ {2}[A-Za-z0-9_-]{12} {2}web .*Chrome on macOS.*connected .*, last used /), expect.stringMatching(/^ {2}an invite, until /)]);

    t.out.length = 0;
    expect(await service.revoke(t.d, undefined, { guest: "sam lee" })).toBe(0);
    expect(t.out).toEqual([expect.stringMatching(/^revoked sam lee \(guest\): 1 token \([A-Za-z0-9_-]{12}\), and any invite outstanding; their sessions are closed$/), "their comments stay. A guest invited by this name later is someone else, who can't edit them"]);
    expect((await through(t.origin, "/me", undefined, json.token)).status).toBe(401);
    await refused(service.revoke(t.d, undefined, { guest: "Sam Lee" }), "no guest here has that name");
  });

  it("aren't mixed up with people on GitHub: one or the other is named, and only a guest has repositories and days", async () => {
    const t = await setup();
    const one = "name one person: a GitHub login, or `--guest <name>` for someone with no GitHub account";
    await refused(service.invite(t.d, undefined), one);
    await refused(service.invite(t.d, "alice", { guest: "Alice" }), one);
    for (const more of [{ repo: ["alpha"] }, { days: "3" }]) await refused(service.invite(t.d, "alice", more), "--repo and --days are for a guest: GitHub says which repositories someone with an account can read, and until when");
    for (const days of ["0", "366", "1.5", "x", "30d"]) await refused(service.invite(t.d, undefined, { guest: "Sam", days }), "--days takes a whole number of days, 1 to 365");
    await refused(service.revoke(t.d, undefined), "name one: a GitHub login, a token id from `docsworth service people`, or `--guest <name>`");
    await refused(service.revoke(t.d, "alice", { guest: "Alice" }), "name one: a GitHub login, a token id from `docsworth service people`, or `--guest <name>`");
    await refused(service.invite(t.d, undefined, { guest: "Sam", repo: ["beta"] }), "beta doesn't take guests: set `guests: internal` under `policy` in its .knowledge/config.yaml, through a pull request, then update this server's checkout");
    expect(t.people.guests()).toEqual([]);
  });
});
