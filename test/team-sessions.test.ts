import { mkdtempSync, rmSync } from "node:fs";
import { request } from "node:http";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { afterEach, describe, expect, it } from "vitest";
import type { Identity } from "../src/core/acl.js";
import { type AuditEvent, AuditLog, type AuditSink } from "../src/core/audit-log.js";
import { ManagedRepo, type Stoppable } from "../src/core/serve/repo-host.js";
import type { IdentitySource } from "../src/core/service.js";
import { startServer, type TeamServer } from "../src/core/serve/server.js";
import { SessionTable } from "../src/core/serve/sessions.js";
import type { TeamConfig } from "../src/core/service/registry.js";
import { PeopleStore, type Person } from "../src/core/team/people.js";
import type { RepoAccess } from "../src/core/team/routes.js";
import { fixedIdentity, makeRepo, NOW, page } from "./helpers.js";

// A team server's sessions and audit (R26–R28): a session is found only with the token that
// opened it, a person's sessions are capped and reclaimed among their own, revoking closes
// them, every call is recorded as the person, and each step of a token's life reaches every
// started repo's log, `invited`, `self_invited` and `claimed` failing closed. Each person's
// identity here is a fixed one, given to the sessions through `personIdentity`.

const SERVER_TOKEN = "s".repeat(43);
const ORIGIN = "https://docs.example.com";
const HOST = "docs.example.com";
const config: TeamConfig = { origin: ORIGIN, host: HOST, tokenIdleDays: 90, inviteHours: 24 };

const SERVER_WHO: Identity = { mode: "github", login: "docsworth-bot", teams: new Set(["x", "y"]), repoAccess: true, canWrite: true };
const PEOPLE: Record<string, Identity> = {
  alice: { mode: "github", login: "alice", teams: new Set(["x"]), repoAccess: true, canWrite: true },
  bob: { mode: "github", login: "bob", teams: new Set(["y"]), repoAccess: true, canWrite: false },
};
const USERS: Record<string, number> = { alice: 101, bob: 202 };
const ACCESS: Record<number, Record<string, RepoAccess>> = { 101: { alpha: "write", beta: "read" }, 202: { alpha: "read", beta: "read" } };

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

class MemorySink implements AuditSink {
  readonly name = "memory";
  readonly required = true;
  readonly events: AuditEvent[] = [];
  fail = false;
  async write(e: AuditEvent): Promise<void> {
    if (this.fail) throw new Error("the disk is full");
    this.events.push(e);
  }
}

interface Setup {
  /** Sessions per person, and per repo. */
  perPerson?: number;
  max?: number;
  /** false: the repos' sessions have no identity for people. */
  forPeople?: boolean;
  /** Each person's identity, if not PEOPLE's. */
  identity?: (p: Person) => IdentitySource;
  /** Each repo's start: throws to make it unavailable, or waits. */
  start?: () => Promise<void>;
}

async function teamServer(o: Setup = {}) {
  const dir = mkdtempSync(join(tmpdir(), "docsworth-team-sessions-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const clock = { now: Date.parse("2026-12-13T10:00:00Z") };
  const people = new PeopleStore(dir, { idleDays: 90, clock: () => clock.now });
  const sinks: Record<string, MemorySink> = {};
  const hosts = ["alpha", "beta"].map((name) => {
    const repo = makeRepo({
      "knowledge/index.md": page({ id: "index", title: `${name} index` }),
      "knowledge/x-only.md": page({ id: "x-only", title: "For x", acl: "x" }),
      "knowledge/y-only.md": page({ id: "y-only", title: "For y", acl: "y" }),
    });
    cleanups.push(repo.cleanup);
    const sink = (sinks[name] = new MemorySink());
    const audit = new AuditLog([sink], { session: `serve-${name}`, server: { version: "test", repo: null, commit: null } }, () => NOW, () => {});
    return new ManagedRepo(name, {
      start: async (): Promise<Stoppable> => {
        await o.start?.();
        const sessions = new SessionTable({
          root: repo.root,
          identity: fixedIdentity(SERVER_WHO),
          who: SERVER_WHO,
          audit,
          includeQueries: false,
          now: () => NOW,
          log: () => {},
          ...(o.forPeople === false ? {} : { personIdentity: o.identity ?? ((p: Person) => fixedIdentity(PEOPLE[p.login ?? ""]!)) }),
          ...(o.perPerson ? { maxPerPerson: o.perPerson } : {}),
          ...(o.max ? { maxSessions: o.max } : {}),
        });
        return { sessions, who: SERVER_WHO, audit, stop: () => sessions.close() };
      },
    });
  });
  // No `step`: the server records each step in every started repo's log.
  const team: TeamServer = {
    config,
    people,
    access: async (who, repo) => ACCESS[who.userId ?? 0]?.[repo] ?? null,
    guestRepos: async () => [],
    user: async (login) => (USERS[login] ? { id: USERS[login]!, login } : null),
  };
  const s = await startServer({ repos: hosts, port: 0, token: SERVER_TOKEN, extensions: new Set(), webRoot: null, log: () => {}, team });
  cleanups.push(() => s.close());
  if (!o.start) for (const h of s.hosts) await h.ready();
  const table = (name = "alpha") => s.hosts.find((h) => h.name === name)!.started()!.sessions;
  return { s, port: s.port, people, sinks, clock, table };
}

interface Raw {
  method?: string;
  path: string;
  host?: string;
  origin?: string;
  token?: string;
  headers?: Record<string, string>;
  body?: string;
  holdBody?: Promise<void>;
}

function raw(port: number, o: Raw) {
  return new Promise<{ status: number; headers: Record<string, string | string[] | undefined>; json: Record<string, any> }>((done, fail) => {
    const headers: Record<string, string> = { host: o.host ?? `127.0.0.1:${port}`, ...o.headers };
    if (o.origin) headers.origin = o.origin;
    if (o.token) headers.authorization = `Bearer ${o.token}`;
    if (o.body !== undefined) headers["content-type"] ??= "application/json";
    const req = request({ host: "127.0.0.1", port, method: o.method ?? (o.body === undefined ? "GET" : "POST"), path: o.path, headers }, (res) => {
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
    if (!o.holdBody) return void req.end(o.body);
    req.flushHeaders();
    void o.holdBody.then(() => req.end(o.body));
  });
}

const MCP = { accept: "application/json, text/event-stream" };
const INIT = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "raw", version: "1" } } });
const LIST = JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" });
const NO_SESSION = { code: "not_found", message: "no such session; it may have expired: start a new one" };

const open = (port: number, token: string, repo = "alpha") => raw(port, { path: `/r/${repo}/mcp`, token, headers: MCP, body: INIT });
const inSession = (port: number, token: string, sid: string, holdBody?: Promise<void>) =>
  raw(port, { path: "/r/alpha/mcp", token, headers: { ...MCP, "mcp-session-id": sid, "mcp-protocol-version": "2025-06-18" }, body: LIST, holdBody });
const sidOf = (r: { headers: Record<string, string | string[] | undefined> }) => r.headers["mcp-session-id"] as string;
const idOf = (token: string) => token.slice(4, 16);
const admin = (port: number, path: string, body?: unknown) => raw(port, { path, token: SERVER_TOKEN, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });

/** Invites `login` as the admin, and claims it from the team origin: their token. */
async function connect(port: number, login: string, client = "web"): Promise<string> {
  const inv = await admin(port, "/admin/invite", { login });
  expect(inv.status).toBe(200);
  return claim(port, inv.json.link, client);
}

async function claim(port: number, link: string, client = "web"): Promise<string> {
  const code = /#i=([A-Za-z0-9_-]{22})$/.exec(link)![1]!;
  const r = await raw(port, { path: "/invite/claim", host: HOST, origin: ORIGIN, body: JSON.stringify({ code, client, label: "Chrome on macOS" }) });
  expect(r.status).toBe(200);
  return r.json.token;
}

async function mcpClient(port: number, token: string) {
  const transport = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/r/alpha/mcp`), { requestInit: { headers: { authorization: `Bearer ${token}` } } });
  const c = new Client({ name: "docsworth-web", version: "0.0.1" });
  await c.connect(transport);
  cleanups.push(() => c.close());
  return c;
}

describe("a session is its token's (R26)", () => {
  it("finds a session only with the token that opened it, even among one person's own tokens", async () => {
    const { port } = await teamServer();
    const alice = await connect(port, "alice");
    const aliceExt = await connect(port, "alice", "extension");
    const bob = await connect(port, "bob");
    const opened = await open(port, alice);
    expect(opened.status).toBe(200);
    const sid = sidOf(opened);
    expect((await inSession(port, alice, sid)).status).toBe(200);
    for (const other of [aliceExt, bob]) {
      const r = await inSession(port, other, sid);
      expect(r.status).toBe(404);
      expect(r.json.error).toEqual(NO_SESSION); // what an id that doesn't exist gets
    }
    expect((await inSession(port, alice, "00000000-0000-0000-0000-000000000000")).json.error).toEqual(NO_SESSION);
    expect((await inSession(port, alice, sid)).status).toBe(200); // still hers, and still open
  });

  it("serves each person by their own identity, never the server's", async () => {
    const { port } = await teamServer();
    const alice = await mcpClient(port, await connect(port, "alice"));
    const bob = await mcpClient(port, await connect(port, "bob"));
    const caps = await alice.callTool({ name: "ui_capabilities", arguments: {} });
    expect(caps.structuredContent).toMatchObject({ mode: "github", login: "alice" });
    expect((await bob.callTool({ name: "ui_capabilities", arguments: {} })).structuredContent).toMatchObject({ login: "bob", writes: false });
    // The server's account is on both teams; each person sees only their own team's page.
    expect((await alice.callTool({ name: "read", arguments: { id: "x-only" } })).structuredContent).toMatchObject({ id: "x-only" });
    expect((await alice.callTool({ name: "read", arguments: { id: "y-only" } })).structuredContent).toMatchObject({ error: { code: "not_found" } });
    expect((await bob.callTool({ name: "read", arguments: { id: "x-only" } })).structuredContent).toMatchObject({ error: { code: "not_found" } });
  });

  it("refuses a person where the repo has no identity for people, rather than serve them as the server", async () => {
    const { port, table } = await teamServer({ forPeople: false });
    const r = await open(port, await connect(port, "alice"));
    expect(r.status).toBe(503);
    expect(r.json.error).toEqual({ code: "unavailable", message: "this repository can't serve people's sessions yet" });
    expect(table().size).toBe(0);
  });

  it("refuses the server's token on sessions kept for people, where a server without team mode sends one", async () => {
    // A repo whose sessions are for people, in a server not in team mode: its token isn't a person's.
    const repo = makeRepo({ "knowledge/index.md": page({ id: "index", title: "Index" }) });
    cleanups.push(repo.cleanup);
    const sessions = new SessionTable({ root: repo.root, identity: fixedIdentity(SERVER_WHO), who: SERVER_WHO, audit: null, includeQueries: false, now: () => NOW, log: () => {}, personIdentity: (p) => fixedIdentity(PEOPLE[p.login ?? ""]!) });
    const host = new ManagedRepo("alpha", { start: async () => ({ sessions, who: SERVER_WHO, audit: null, stop: () => sessions.close() }) });
    const s = await startServer({ repos: [host], port: 0, token: SERVER_TOKEN, extensions: new Set(), webRoot: null, log: () => {} });
    cleanups.push(() => s.close());
    await host.ready();
    const r = await raw(s.port, { path: "/r/alpha/mcp", token: SERVER_TOKEN, headers: MCP, body: INIT });
    expect(r.status).toBe(503);
    expect(r.json.error).toEqual({ code: "unavailable", message: "this repository's sessions are for people, each with their own token" });
    expect(sessions.size).toBe(0);
  });
});

describe("sessions per person (R27)", () => {
  const PERSON_BUSY = (n: number) => ({ code: "unavailable", message: `you have ${n} sessions open on this repository, all busy; try again in a moment` });
  const REPO_BUSY = (n: number) => ({ code: "unavailable", message: `this repository is answering ${n} sessions at once; try again in a moment` });

  it("makes room for a person at their cap by closing their own idlest session, never someone else's", async () => {
    const { port, table } = await teamServer({ perPerson: 2, max: 10 });
    const alice = await connect(port, "alice");
    const bob = await connect(port, "bob");
    const b1 = sidOf(await open(port, bob)); // idle longest of all
    await new Promise((r) => setTimeout(r, 5));
    const a1 = sidOf(await open(port, alice));
    await new Promise((r) => setTimeout(r, 5));
    const a2 = sidOf(await open(port, alice));
    const a3 = await open(port, alice);
    expect(a3.status).toBe(200);
    expect((await inSession(port, alice, a1)).json.error).toEqual(NO_SESSION); // her idlest
    expect((await inSession(port, alice, a2)).status).toBe(200);
    expect((await inSession(port, alice, sidOf(a3))).status).toBe(200);
    expect((await inSession(port, bob, b1)).status).toBe(200);
    expect(table().size).toBe(3);
  });

  it("counts a person's sessions across their tokens", async () => {
    const { port } = await teamServer({ perPerson: 2, max: 10 });
    const web = await connect(port, "alice");
    const ext = await connect(port, "alice", "extension");
    const w1 = sidOf(await open(port, web));
    await new Promise((r) => setTimeout(r, 5));
    const w2 = sidOf(await open(port, web));
    expect((await open(port, ext)).status).toBe(200);
    expect((await inSession(port, web, w1)).json.error).toEqual(NO_SESSION);
    expect((await inSession(port, web, w2)).status).toBe(200);
  });

  it("refuses past the repo's cap rather than close another person's session", async () => {
    const { port, table } = await teamServer({ perPerson: 2, max: 3 });
    const alice = await connect(port, "alice");
    const bob = await connect(port, "bob");
    const a1 = sidOf(await open(port, alice));
    await new Promise((r) => setTimeout(r, 5));
    await open(port, alice);
    const b1 = sidOf(await open(port, bob));
    const refused = await open(port, bob); // under his own cap, but the repo is full
    expect(refused.status).toBe(503);
    expect(refused.json.error).toEqual(REPO_BUSY(3));
    expect((await inSession(port, alice, a1)).status).toBe(200);
    expect((await inSession(port, bob, b1)).status).toBe(200);
    expect((await open(port, alice)).status).toBe(200); // at her own cap: she reclaims her own
    expect(table().size).toBe(3);
    expect((await inSession(port, bob, b1)).status).toBe(200);
  });

  it("past the repo's cap, closes a session quiet for over half an hour, whoever's it is, and none quiet for less", async () => {
    const { port, table } = await teamServer({ perPerson: 3, max: 3 });
    const alice = await connect(port, "alice");
    const bob = await connect(port, "bob");
    const a1 = sidOf(await open(port, alice));
    const a2 = sidOf(await open(port, alice));
    const b1 = sidOf(await open(port, bob));
    const quiet = async (sid: string, minutes: number) => {
      const s = (table() as unknown as { sessions: Map<string, { active: number; lastUsed: number }> }).sessions.get(sid)!;
      await expect.poll(() => s.active).toBe(0); // its answer may arrive here first
      s.lastUsed = Date.now() - minutes * 60_000;
    };
    await quiet(a1, 31);
    await quiet(a2, 29);
    expect((await open(port, bob)).status).toBe(200); // under his own cap, and the repo is full
    expect(table().size).toBe(3);
    expect((await inSession(port, alice, a1)).json.error).toEqual(NO_SESSION);
    await quiet(a2, 29);
    const refused = await open(port, bob);
    expect(refused.status).toBe(503);
    expect(refused.json.error).toEqual(REPO_BUSY(3));
    for (const [who, sid] of [[alice, a2], [bob, b1]] as const) expect((await inSession(port, who, sid)).status).toBe(200);
  });

  it("refuses a person whose every session is busy, and serves them once one is idle", async () => {
    const { port } = await teamServer({ perPerson: 1, max: 10 });
    const alice = await connect(port, "alice");
    const a1 = sidOf(await open(port, alice));
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    const call = inSession(port, alice, a1, held);
    await new Promise((r) => setTimeout(r, 50));
    const refused = await open(port, alice);
    expect(refused.status).toBe(503);
    expect(refused.json.error).toEqual(PERSON_BUSY(1));
    release();
    expect((await call).status).toBe(200);
    expect((await open(port, alice)).status).toBe(200);
  });

  it("counts a person's session still starting against their cap, and never reclaims it", async () => {
    // The first session's identity answers late: the session is still starting meanwhile.
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let asked = 0;
    const identity = (p: Person): IdentitySource => ({
      get: async () => {
        if (asked++ === 0) await gate;
        return PEOPLE[p.login ?? ""]!;
      },
      fresh: async () => PEOPLE[p.login ?? ""]!,
      github: null,
    });
    const { port, table } = await teamServer({ perPerson: 1, max: 10, identity });
    const alice = await connect(port, "alice");
    const first = open(port, alice);
    await expect.poll(() => asked).toBe(1);
    const second = await open(port, alice);
    expect(second.status).toBe(503);
    expect(second.json.error).toEqual(PERSON_BUSY(1));
    release();
    expect((await first).status).toBe(200);
    expect(table().size).toBe(1);
  });

  it("holds a person's cap under concurrent starts", async () => {
    const { port, table } = await teamServer({ perPerson: 2, max: 10 });
    const alice = await connect(port, "alice");
    const sizes: number[] = [];
    const starts = await Promise.all(Array.from({ length: 8 }, () => open(port, alice).then((r) => (sizes.push(table().size), r))));
    expect(Math.max(...sizes)).toBeLessThanOrEqual(2);
    for (const r of starts) expect(r.status === 200 || (r.status === 503 && r.json.error.message === PERSON_BUSY(2).message), JSON.stringify(r.json)).toBe(true);
    expect(table().size).toBe(2);
  });
});

describe("revoking closes a person's sessions", () => {
  it("closes every session of a revoked person, and of a token its holder revokes, leaving others'", async () => {
    const { port, table } = await teamServer();
    const alice = await connect(port, "alice");
    const bob = await connect(port, "bob");
    const bobExt = await connect(port, "bob", "extension");
    await open(port, alice);
    await open(port, alice);
    await open(port, alice, "beta");
    const b1 = sidOf(await open(port, bob));
    await open(port, bobExt);
    expect([table().size, table("beta").size]).toEqual([4, 1]);
    expect((await admin(port, "/admin/revoke", { target: "alice" })).status).toBe(200);
    expect([table().size, table("beta").size]).toEqual([2, 0]);
    expect((await raw(port, { path: "/me/revoke", token: bobExt, body: "{}" })).status).toBe(200);
    expect(table().size).toBe(1);
    expect((await inSession(port, bob, b1)).status).toBe(200);
  });
});

describe("audit per person (R28)", () => {
  const OS_USER = userInfo().username;
  const teamEvents = (sink: MemorySink) => sink.events.filter((e) => e.kind === "team").map((e) => ({ actor: e.actor, detail: e.detail }));

  it("names the person, their token and `via: team` as the actor of every call", async () => {
    const { port, sinks } = await teamServer();
    const token = await connect(port, "alice");
    const c = await mcpClient(port, token);
    await c.callTool({ name: "ui_capabilities", arguments: {} });
    await c.callTool({ name: "read", arguments: { id: "x-only" } });
    const calls = sinks.alpha!.events.filter((e) => e.kind === "tool_call");
    expect(calls.map((e) => e.tool)).toEqual(["ui_capabilities", "read"]);
    for (const e of calls) expect(e.actor).toEqual({ login: "alice", mode: "github", teams: ["x"], token: idOf(token), via: "team" });
  });

  it("records each step a person takes in every started repo's log, as that person", async () => {
    const { port, sinks } = await teamServer();
    const inv = await admin(port, "/admin/invite", { login: "alice" });
    const token = await claim(port, inv.json.link);
    const alice = { login: "alice", mode: "github", teams: [], token: idOf(token), via: "team" };
    const self = await raw(port, { path: "/me/invite", token, body: "{}" });
    const child = await claim(port, self.json.link, "extension");
    const ext = { ...alice, token: idOf(child) };
    const again = await raw(port, { path: "/invite/claim", host: HOST, origin: ORIGIN, body: JSON.stringify({ code: self.json.link.split("#i=")[1], client: "web" }) });
    expect(again.status).toBe(404);
    expect((await raw(port, { path: "/me/revoke", token: child, body: "{}" })).status).toBe(200);
    for (const sink of [sinks.alpha!, sinks.beta!])
      expect(teamEvents(sink)).toEqual([
        { actor: { login: OS_USER, mode: "local", teams: [] }, detail: { step: "invited", user_id: 101, login: "alice" } },
        { actor: alice, detail: { step: "claimed", user_id: 101, login: "alice", token: idOf(token) } },
        { actor: alice, detail: { step: "self_invited", user_id: 101, login: "alice", token: idOf(token) } },
        { actor: ext, detail: { step: "claimed", user_id: 101, login: "alice", token: idOf(child) } },
        // Whoever used the link again isn't known: no actor.
        { detail: { step: "claimed_again", user_id: 101, login: "alice" } },
        { actor: ext, detail: { step: "revoked", user_id: 101, login: "alice", token: idOf(child) } },
      ]);
  });

  it("records the admin's revokes as the admin's, and a token found expired as nobody's", async () => {
    const { port, sinks, clock } = await teamServer();
    await connect(port, "alice");
    const bob = await connect(port, "bob");
    const bobExt = await connect(port, "bob", "extension");
    expect((await admin(port, "/admin/revoke", { target: "alice" })).status).toBe(200);
    expect((await admin(port, "/admin/revoke", { target: idOf(bobExt) })).status).toBe(200);
    clock.now += 100 * 86_400_000; // bob's token idle past 90 days
    const expired = await raw(port, { path: "/me", token: bob });
    expect(expired.json.error.code).toBe("token_expired");
    const OS = { login: OS_USER, mode: "local", teams: [] };
    for (const sink of [sinks.alpha!, sinks.beta!])
      expect(teamEvents(sink).slice(-3)).toEqual([
        { actor: OS, detail: { step: "revoked", user_id: 101, login: "alice" } },
        { actor: OS, detail: { step: "revoked", user_id: 202, login: "bob", token: idOf(bobExt) } },
        { detail: { step: "expired", user_id: 202, login: "bob", token: idOf(bob) } },
      ]);
  });

  it("makes no invite when a required log refuses it (invited fails closed)", async () => {
    const { port, sinks, people } = await teamServer();
    sinks.beta!.fail = true;
    const r = await admin(port, "/admin/invite", { login: "alice" });
    expect(r.status).toBe(503);
    expect(r.json.error).toEqual({ code: "unavailable", message: "the audit log couldn't record the invite, so none was made: the audit log (memory) could not record this call: the disk is full" });
    expect(people.list().invites).toEqual([]);
  });

  it("makes no self-invite, and no token from a claim, when a required log refuses them", async () => {
    const { port, sinks, people } = await teamServer();
    const token = await connect(port, "alice");
    const inv = await admin(port, "/admin/invite", { login: "bob" });
    sinks.alpha!.fail = true;
    const self = await raw(port, { path: "/me/invite", token, body: "{}" });
    expect(self.status).toBe(503);
    expect(self.json.error).toEqual({ code: "unavailable", message: "the audit log couldn't record the invite, so none was made; try again" });
    expect(people.list().invites.map((i) => i.login)).toEqual(["bob"]);
    const code = inv.json.link.split("#i=")[1];
    const claimed = await raw(port, { path: "/invite/claim", host: HOST, origin: ORIGIN, body: JSON.stringify({ code, client: "web" }) });
    expect(claimed.status).toBe(503);
    expect(claimed.json.error).toEqual({ code: "unavailable", message: "the claim couldn't be recorded; ask for a new invite" });
    expect(people.list().tokens.map((t) => t.login)).toEqual(["alice"]);
  });

  it("still revokes when the log refuses the record, and closes the sessions", async () => {
    const { port, sinks, people, table } = await teamServer();
    const token = await connect(port, "alice");
    await open(port, token);
    sinks.alpha!.fail = true;
    expect((await admin(port, "/admin/revoke", { target: "alice" })).status).toBe(200);
    expect(people.list().tokens).toEqual([]);
    expect(table().size).toBe(0);
  });

  it("makes no invite while no repository has started to record it", async () => {
    const { port, people } = await teamServer({
      start: async () => {
        throw new Error("GitHub is down");
      },
    });
    const r = await admin(port, "/admin/invite", { login: "alice" });
    expect(r.status).toBe(503);
    expect(r.json.error).toEqual({ code: "unavailable", message: "the audit log couldn't record the invite, so none was made: no repository has started, so no audit log can record it" });
    expect(people.list().invites).toEqual([]);
  });

  it("waits for a repository still starting before recording an invite", async () => {
    let go!: () => void;
    const gate = new Promise<void>((r) => (go = r));
    const { port, sinks } = await teamServer({ start: () => gate });
    const invite = admin(port, "/admin/invite", { login: "alice" });
    await new Promise((r) => setTimeout(r, 100));
    go();
    expect((await invite).status).toBe(200);
    for (const sink of [sinks.alpha!, sinks.beta!]) expect(teamEvents(sink).map((e) => e.detail!.step)).toEqual(["invited"]);
  });
});
