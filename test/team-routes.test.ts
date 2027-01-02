import { chmodSync, mkdtempSync, rmSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { Identity } from "../src/core/acl.js";
import { ManagedRepo, type RepoHost, type Stoppable } from "../src/core/serve/repo-host.js";
import { startServer, type TeamServer } from "../src/core/serve/server.js";
import { SessionTable } from "../src/core/serve/sessions.js";
import type { TeamConfig } from "../src/core/service/registry.js";
import { PeopleStore } from "../src/core/team/people.js";
import type { RepoAccess, StepSubject, TeamStep } from "../src/core/team/routes.js";
import { fixedIdentity, makeRepo, NOW, page } from "./helpers.js";

// Team mode's routes and their checks (R2–R4, R6–R8, R12–R14): the team origin and Host, the
// one exception for the CLI's proof, no pairing, claiming an invite, a person's own routes,
// the admin's, and a person's repos. A person's MCP sessions are in team-sessions.test.ts.

const SERVER_TOKEN = "s".repeat(43);
const EXT = "abcdefghijklmnopabcdefghijklmnop";
const ORIGIN = "https://docs.example.com";
const HOST = "docs.example.com";
const config: TeamConfig = { origin: ORIGIN, host: HOST, tokenIdleDays: 90, inviteHours: 24 };

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

const SERVER_WHO: Identity = { mode: "github", login: "docsworth-bot", teams: new Set(), repoAccess: true, canWrite: true };

function host(name: string): RepoHost {
  const repo = makeRepo({ "knowledge/index.md": page({ id: "index", title: `${name} index` }) });
  cleanups.push(repo.cleanup);
  return new ManagedRepo(name, {
    start: async (): Promise<Stoppable> => {
      const sessions = new SessionTable({ root: repo.root, identity: fixedIdentity(SERVER_WHO), who: SERVER_WHO, audit: null, includeQueries: false, now: () => NOW, log: () => {} });
      return { sessions, who: SERVER_WHO, audit: null, stop: () => sessions.close() };
    },
  });
}

/** GitHub as these tests have it: alice writes alpha, bob reads both, carol reads neither. */
const USERS: Record<string, number> = { alice: 101, bob: 202, carol: 303 };
const ACCESS: Record<number, Record<string, RepoAccess>> = { 101: { alpha: "write" }, 202: { alpha: "read", beta: "read" } };

async function teamServer(opts: { repos?: string[]; idleDays?: number; failStep?: TeamStep; holdStep?: TeamStep; failAccess?: string; socketOnStdin?: boolean } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "docsworth-team-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const clock = { now: Date.parse("2026-12-13T10:00:00Z") };
  const people = new PeopleStore(dir, { idleDays: opts.idleDays ?? 90, clock: () => clock.now });
  const steps: [TeamStep, StepSubject][] = [];
  // A step held at the audit log, as a slow disk would: `reached` once it's waiting, `release` to go on.
  let reached!: () => void;
  let release!: () => void;
  const held = { reached: new Promise<void>((r) => (reached = r)), released: new Promise<void>((r) => (release = r)), release: () => release() };
  const team: TeamServer = {
    config,
    people,
    access: async (who, repo) => {
      if (repo === opts.failAccess) throw new Error("GitHub didn't answer");
      return ACCESS[who.userId ?? 0]?.[repo] ?? null;
    },
    guestRepos: async () => [],
    user: async (login) => (USERS[login.toLowerCase()] ? { id: USERS[login.toLowerCase()]!, login: login.toLowerCase() } : null),
    step: async (step, who) => {
      if (step === opts.failStep) throw new Error("the audit log refused");
      if (step === opts.holdStep) {
        reached();
        await held.released;
      }
      steps.push([step, who]);
    },
  };
  const ask = () => {
    throw new Error("team mode raised a pairing dialog");
  };
  // What the server's log says, as `service run` prints it.
  const logs: string[] = [];
  const s = await startServer({ repos: (opts.repos ?? ["alpha", "beta"]).map(host), port: 0, socketOnStdin: opts.socketOnStdin, token: SERVER_TOKEN, extensions: new Set([EXT]), webRoot: null, log: (m) => logs.push(m), pairing: { ask }, team });
  cleanups.push(() => s.close());
  return { port: s.port, people, steps, clock, dir, held, logs };
}

interface Call {
  method?: string;
  path: string;
  host?: string;
  origin?: string;
  token?: string;
  body?: unknown;
  headers?: Record<string, string>;
  /** Answers status 0 when the server says nothing in this long (one that crashed). */
  timeoutMs?: number;
}

function call(port: number, c: Call): Promise<{ status: number; headers: Record<string, string | string[] | undefined>; json: Record<string, any> }> {
  return new Promise((done, fail) => {
    const headers: Record<string, string> = { host: c.host ?? HOST, ...c.headers };
    if (c.origin) headers.origin = c.origin;
    if (c.token) headers.authorization = `Bearer ${c.token}`;
    const body = c.body === undefined ? undefined : JSON.stringify(c.body);
    if (body) headers["content-type"] = "application/json";
    const req = request({ host: "127.0.0.1", port, method: c.method ?? (body ? "POST" : "GET"), path: c.path, headers }, (res) => {
      let text = "";
      res.on("data", (d: Buffer) => (text += d));
      res.on("end", () => {
        let json: Record<string, any> = {};
        try {
          json = JSON.parse(text);
        } catch {
          /* not JSON */
        }
        done({ status: res.statusCode!, headers: res.headers, json });
      });
    });
    req.on("error", fail);
    if (c.timeoutMs)
      req.setTimeout(c.timeoutMs, () => {
        done({ status: 0, headers: {}, json: {} });
        req.destroy();
      });
    req.end(body);
  });
}

const admin = (port: number, path: string, body?: unknown) => call(port, { path, host: `127.0.0.1:${port}`, token: SERVER_TOKEN, body, method: body === undefined ? "GET" : "POST" });

/** Invites `login` as the admin, and claims it from the team origin: their token. */
async function connect(port: number, login: string, client = "web"): Promise<string> {
  const inv = await admin(port, "/admin/invite", { login });
  expect(inv.status).toBe(200);
  const code = /#i=([A-Za-z0-9_-]{22})$/.exec(inv.json.link)![1]!;
  const claimed = await call(port, { path: "/invite/claim", origin: ORIGIN, body: { code, client, label: "Chrome on macOS" } });
  expect(claimed.status).toBe(200);
  return claimed.json.token;
}

describe("who may reach a team server (R2–R4)", () => {
  it("listens on 127.0.0.1 and answers the team host, or loopback for a front that rewrites Host", async () => {
    const { port } = await teamServer();
    expect((await call(port, { path: "/mode" })).json).toEqual({ mode: "team" });
    expect((await call(port, { path: "/mode", host: `127.0.0.1:${port}` })).json).toEqual({ mode: "team" });
    const rebound = await call(port, { path: "/mode", host: "evil.example" });
    expect(rebound.status).toBe(403);
    expect(rebound.json.error).toEqual({ code: "forbidden", message: `this server answers only to ${HOST}, and to 127.0.0.1 and localhost on its own port` });
  });

  it("takes the team origin and allowed extensions, and refuses the loopback origin and other sites", async () => {
    const { port } = await teamServer();
    const token = await connect(port, "alice");
    expect((await call(port, { path: "/me", origin: ORIGIN, token })).status).toBe(200);
    const ext = await call(port, { path: "/me", origin: `chrome-extension://${EXT}`, token });
    expect(ext.status).toBe(200);
    expect(ext.headers["access-control-allow-origin"]).toBe(`chrome-extension://${EXT}`);
    for (const origin of [`http://127.0.0.1:${port}`, `http://localhost:${port}`, "https://evil.example", "http://docs.example.com"]) {
      for (const path of ["/me", "/r/alpha/mcp", "/", "/mode"]) expect((await call(port, { path, origin, token })).status, `${origin} ${path}`).toBe(403);
      const claim = await call(port, { path: "/invite/claim", origin, body: { code: "Z".repeat(22), client: "web" } });
      expect(claim.status).toBe(403);
      expect(claim.json.error.message).toBe("only this server's own pages, or the Docsworth browser extension, can claim an invite");
    }
  });

  it("answers the CLI's proof from loopback and through the team origin, and no other origin", async () => {
    const { port } = await teamServer();
    const nonce = "n".repeat(43);
    for (const origin of [`http://127.0.0.1:${port}`, ORIGIN]) {
      const r = await call(port, { path: "/pair/prove", host: `127.0.0.1:${port}`, origin, body: { nonce } });
      expect(r.status, origin).toBe(200);
      expect(r.json.proof).toMatch(/^[A-Za-z0-9_-]{43}$/);
    }
    expect((await call(port, { path: "/pair/prove", origin: "https://evil.example", body: { nonce } })).status).toBe(403);
  });

  it("decides nothing by forwarded headers", async () => {
    const { port } = await teamServer();
    const token = await connect(port, "alice");
    const forged = { "x-forwarded-for": "10.0.0.1", "x-forwarded-host": "127.0.0.1", "x-forwarded-proto": "http", forwarded: "for=10.0.0.1;host=evil.example" };
    for (const c of [{ path: "/me", origin: ORIGIN, token }, { path: "/me", host: "evil.example", token }, { path: "/admin/people", token: SERVER_TOKEN }]) {
      const plain = await call(port, c);
      const with_ = await call(port, { ...c, headers: forged });
      expect({ status: with_.status, json: with_.json }).toEqual({ status: plain.status, json: plain.json });
    }
  });
});

describe("no pairing in team mode (R14)", () => {
  it("answers every pairing route but the proof, and the single-use links, with team_mode, raising no dialog", async () => {
    const { port } = await teamServer();
    for (const [path, body] of [["/pair", {}], ["/pair/status", { request: "r".repeat(22) }], ["/pair/cancel", { request: "r".repeat(22) }], ["/connect", { code: "c".repeat(22) }], ["/connect/issue", undefined]] as const) {
      const r = await call(port, { path, origin: ORIGIN, body: body ?? {}, token: path === "/connect/issue" ? SERVER_TOKEN : undefined });
      expect(r.status, path).toBe(404);
      expect(r.json.error).toEqual({ code: "team_mode", message: "this server connects people by invite: ask its admin for a link" });
    }
  });

  it("never lets the server token reach MCP, /repos or /me, nor a person's token the admin's routes", async () => {
    const { port } = await teamServer();
    const token = await connect(port, "alice");
    for (const path of ["/r/alpha/mcp", "/repos", "/me"]) {
      const r = await call(port, { path, token: SERVER_TOKEN, method: path === "/r/alpha/mcp" ? "POST" : "GET" });
      expect(r.status, path).toBe(401);
      expect(r.json.error.code).toBe("unauthorized");
    }
    const r = await call(port, { path: "/admin/people", host: `127.0.0.1:${port}`, token });
    expect(r.status).toBe(401);
    // And the admin's routes refuse a request that names the team origin, server token or not.
    const named = await call(port, { path: "/admin/people", token: SERVER_TOKEN });
    expect(named.status).toBe(403);
    expect(named.json.error).toEqual({ code: "forbidden", message: "the admin's routes answer only on 127.0.0.1" });
  });
});

describe("invites (R6–R8)", () => {
  it("issues a link for a login GitHub gives access, which claims once, on the record", async () => {
    const { port, steps } = await teamServer();
    const inv = await admin(port, "/admin/invite", { login: "alice" });
    expect(inv.status).toBe(200);
    expect(inv.json).toMatchObject({ login: "alice", repos: [{ name: "alpha", access: "write" }] });
    expect(inv.json.link).toMatch(/^https:\/\/docs\.example\.com\/#i=[A-Za-z0-9_-]{22}$/);
    const code = inv.json.link.split("#i=")[1];
    const first = await call(port, { path: "/invite/claim", origin: ORIGIN, body: { code, client: "web", label: "Chrome" } });
    expect(first.status).toBe(200);
    expect(first.json).toMatchObject({ login: "alice" });
    expect(first.json.token).toMatch(/^dwp_/);
    const again = await call(port, { path: "/invite/claim", origin: ORIGIN, body: { code, client: "web" } });
    const stranger = await call(port, { path: "/invite/claim", origin: ORIGIN, body: { code: "Q".repeat(22), client: "web" } });
    for (const r of [again, stranger]) {
      expect(r.status).toBe(404);
      expect(r.json.error).toEqual({ code: "not_found", message: "this invite was already used, or has expired: ask for a new one" });
    }
    expect(steps.map(([s, w]) => [s, w.login])).toEqual([
      ["invited", "alice"],
      ["claimed", "alice"],
      ["claimed_again", "alice"],
    ]);
  });

  it("refuses a login GitHub doesn't know, one with no access to any repo, and a bad client", async () => {
    const { port } = await teamServer();
    const unknown = await admin(port, "/admin/invite", { login: "nobody" });
    expect(unknown.status).toBe(404);
    expect(unknown.json.error).toEqual({ code: "no_such_user", message: "GitHub has no user named nobody" });
    const none = await admin(port, "/admin/invite", { login: "carol" });
    expect(none.status).toBe(403);
    expect(none.json.error).toEqual({ code: "no_access", message: "GitHub gives @carol no access to any repository this server serves: give them read access to one first" });
    const inv = await admin(port, "/admin/invite", { login: "bob" });
    const bad = await call(port, { path: "/invite/claim", origin: ORIGIN, body: { code: inv.json.link.split("#i=")[1], client: "phone" } });
    expect(bad.status).toBe(400);
    expect(bad.json.error).toEqual({ code: "invalid", message: "`client` must be web or extension" });
  });

  it("undoes a claim it couldn't record", async () => {
    const { port, people } = await teamServer({ failStep: "claimed" });
    const inv = await admin(port, "/admin/invite", { login: "alice" });
    const r = await call(port, { path: "/invite/claim", origin: ORIGIN, body: { code: inv.json.link.split("#i=")[1], client: "web" } });
    expect(r.status).toBe(503);
    expect(r.json.error).toEqual({ code: "unavailable", message: "the claim couldn't be recorded; ask for a new invite" });
    expect(people.list().tokens).toEqual([]);
  });

  it("keeps a valid invite claimable while bad codes flood in", async () => {
    const { port } = await teamServer();
    const inv = await admin(port, "/admin/invite", { login: "alice" });
    let limited = 0;
    for (let i = 0; i < 40; i++) if ((await call(port, { path: "/invite/claim", origin: ORIGIN, body: { code: "Z".repeat(22), client: "web" } })).status === 429) limited++;
    expect(limited).toBe(10);
    const r = await call(port, { path: "/invite/claim", origin: ORIGIN, body: { code: inv.json.link.split("#i=")[1], client: "web" } });
    expect(r.status).toBe(200);
  });
});

describe("a person's routes, and their repos (R13, R16)", () => {
  it("fails closed where GitHub doesn't answer for a person's access: the MCP route 503s naming nothing, and /repos leaves the repo out", async () => {
    const { port } = await teamServer({ failAccess: "beta" });
    const token = await connect(port, "bob");
    expect((await call(port, { path: "/repos", origin: ORIGIN, token })).json).toEqual({ repos: [{ name: "alpha", state: "ready", access: "read" }] });
    const r = await call(port, { path: "/r/beta/mcp", origin: ORIGIN, token, method: "POST" });
    expect([r.status, r.json.error]).toEqual([503, { code: "unavailable", message: "couldn't check your access on GitHub; try again in a moment" }]);
  });

  it("lists only the repos GitHub gives the person, and treats any other as a name that doesn't exist", async () => {
    const { port } = await teamServer();
    const token = await connect(port, "alice");
    const repos = await call(port, { path: "/repos", origin: ORIGIN, token });
    expect(repos.json).toEqual({ repos: [{ name: "alpha", state: "ready", access: "write" }] });
    expect((await call(port, { path: "/me", origin: ORIGIN, token })).json).toEqual({ login: "alice", repos: [{ name: "alpha", access: "write" }] });
    const hidden = await call(port, { path: "/r/beta/mcp", origin: ORIGIN, token, method: "POST" });
    expect(hidden.status).toBe(404);
    expect(hidden.json.error).toEqual({ code: "unknown_repo", message: "no repository named beta on this server" });
    const missing = await call(port, { path: "/r/gamma/mcp", origin: ORIGIN, token, method: "POST" });
    expect(missing.json.error).toEqual({ code: "unknown_repo", message: "no repository named gamma on this server" });
  });

  it("serves MCP only at a repo's own path, even on a server of one repo", async () => {
    const { port } = await teamServer({ repos: ["alpha"] });
    const token = await connect(port, "alice");
    const r = await call(port, { path: "/mcp", origin: ORIGIN, token, method: "POST" });
    expect(r.status).toBe(404);
    expect(r.json.error.code).toBe("choose_repo");
  });

  it("mints a self-invite for another client, and revoking a token takes what it minted", async () => {
    const { port, steps } = await teamServer();
    const a = await connect(port, "alice");
    const mine = await call(port, { path: "/me/invite", origin: ORIGIN, token: a, method: "POST" });
    expect(mine.status).toBe(200);
    const code = mine.json.link.split("#i=")[1];
    const b = await call(port, { path: "/invite/claim", origin: `chrome-extension://${EXT}`, body: { code, client: "extension", label: "the extension" } });
    expect(b.json.login).toBe("alice");
    const revoked = await call(port, { path: "/me/revoke", origin: ORIGIN, token: a, method: "POST" });
    expect(revoked.json.revoked).toHaveLength(2);
    for (const t of [a, b.json.token]) expect((await call(port, { path: "/me", origin: ORIGIN, token: t })).status).toBe(401);
    expect(steps.map(([s]) => s)).toEqual(["invited", "claimed", "self_invited", "claimed", "revoked"]);
  });

  it("says a token idle too long has expired", async () => {
    const { port, clock } = await teamServer({ idleDays: 1 });
    const token = await connect(port, "alice");
    clock.now += 3 * 86_400_000;
    const r = await call(port, { path: "/me", origin: ORIGIN, token });
    expect(r.status).toBe(401);
    expect(r.json.error).toEqual({ code: "token_expired", message: "this token went unused too long and has expired: ask for a new invite" });
  });

  it("makes no self-invite for a person revoked while it waited on the audit log (R12)", async () => {
    const { port, people, held } = await teamServer({ holdStep: "self_invited" });
    const a = await connect(port, "alice");
    const asked = call(port, { path: "/me/invite", origin: ORIGIN, token: a, method: "POST" });
    await held.reached;
    expect((await admin(port, "/admin/revoke", { target: "alice" })).status).toBe(200);
    held.release();
    const r = await asked;
    expect(r.status).toBe(401);
    expect(r.json.error).toEqual({ code: "unauthorized", message: "this token was revoked while the invite was being made, so none was made" });
    expect(people.list().invites).toEqual([]);
  });

  it("answers 503, and keeps serving, when the disk refuses a token's day of use", async () => {
    const { port, clock, dir } = await teamServer();
    const a = await connect(port, "alice");
    clock.now += 86_400_000; // a new day: the check saves the token's last use
    chmodSync(dir, 0o500);
    let r: Awaited<ReturnType<typeof call>>;
    try {
      r = await call(port, { path: "/me", origin: ORIGIN, token: a, timeoutMs: 2000 });
    } finally {
      chmodSync(dir, 0o700);
    }
    expect(r.status).toBe(503);
    expect(r.json.error).toEqual({ code: "unavailable", message: "the server couldn't save its record of this token; try again in a moment" });
    expect((await call(port, { path: "/me", origin: ORIGIN, token: a })).status).toBe(200);
  });
});

describe("the admin's routes (R11, R12, R14)", () => {
  it("lists people with their repos and clients, never a secret, and revokes a person with their invite", async () => {
    const { port, people } = await teamServer();
    const token = await connect(port, "alice");
    await admin(port, "/admin/invite", { login: "bob" });
    const listed = await admin(port, "/admin/people");
    expect(JSON.stringify(listed.json)).not.toContain(token.slice(-43));
    expect(listed.json.people).toEqual([
      expect.objectContaining({ userId: 101, login: "alice", repos: [{ name: "alpha", access: "write" }], invite: null, tokens: [expect.objectContaining({ client: "web", label: "Chrome on macOS" })] }),
      expect.objectContaining({ userId: 202, login: "bob", tokens: [], invite: expect.any(String) }),
    ]);
    const r = await admin(port, "/admin/revoke", { target: "bob" });
    expect(r.json).toEqual({ revoked: [] });
    expect(people.list().invites).toEqual([]);
    const gone = await admin(port, "/admin/revoke", { target: "alice" });
    expect(gone.json.revoked).toHaveLength(1);
    expect((await call(port, { path: "/me", origin: ORIGIN, token })).status).toBe(401);
    const unknown = await admin(port, "/admin/revoke", { target: "carol" });
    expect(unknown.status).toBe(404);
  });

  it("says in the server's log who connected which client, and each revoke, with the tokens it took (the real run's step 9)", async () => {
    const { port, logs } = await teamServer();
    const web = await connect(port, "alice");
    const ext = await connect(port, "bob", "extension");
    await admin(port, "/admin/invite", { login: "alice" }); // an invite outstanding, besides her token
    const id = (t: string) => /^dwp_([A-Za-z0-9_-]{12})_/.exec(t)![1]!;
    expect(logs).toEqual([`@alice connected a browser (token ${id(web)})`, `@bob connected an extension (token ${id(ext)})`]);
    logs.length = 0;
    expect((await admin(port, "/admin/revoke", { target: "alice" })).status).toBe(200);
    expect(logs).toEqual([`revoked @alice: 1 token (${id(web)}) and any invite outstanding; their sessions are closed`]);
    logs.length = 0;
    expect((await call(port, { path: "/me/revoke", origin: ORIGIN, token: ext, method: "POST" })).status).toBe(200);
    expect(logs).toEqual([`@bob disconnected: 1 token (${id(ext)}) revoked; their sessions are closed`]);
    logs.length = 0;
    await admin(port, "/admin/invite", { login: "bob" });
    expect((await admin(port, "/admin/revoke", { target: "bob" })).status).toBe(200);
    expect(logs).toEqual(["revoked @bob's outstanding invite; no client of theirs was connected"]);
    const again = await connect(port, "alice");
    logs.length = 0;
    expect((await admin(port, "/admin/revoke", { target: id(again) })).status).toBe(200);
    expect(logs).toEqual([`revoked @alice's token ${id(again)}: 1 token (${id(again)}); their sessions are closed`]);
  });

  it("answers every repo's state at /admin/repos, as /repos does in local mode", async () => {
    const { port } = await teamServer();
    const r = await admin(port, "/admin/repos");
    expect(r.json.repos.map((x: { name: string; state: string }) => [x.name, x.state])).toEqual([
      ["alpha", "ready"],
      ["beta", "ready"],
    ]);
  });

  it("tells the admin whether macOS holds the port, and nobody else", async () => {
    const { port } = await teamServer({ socketOnStdin: true }); // a test's standard input is no such socket
    expect((await admin(port, "/admin/repos")).json.port_held).toBe(false);
    const theirs = await call(port, { path: "/repos", token: await connect(port, "alice") });
    expect([theirs.status, theirs.json]).toEqual([200, { repos: [{ name: "alpha", state: "ready", access: "write" }] }]);
  });
});
