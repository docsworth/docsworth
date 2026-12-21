import { request } from "node:http";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { afterEach, describe, expect, it } from "vitest";
import type { Identity } from "../src/core/acl.js";
import { type AuditEvent, AuditLog, type AuditSink } from "../src/core/audit-log.js";
import type { DialogResult } from "../src/core/serve/dialog.js";
import { ManagedRepo, type RepoHost, repoName, type Stoppable } from "../src/core/serve/repo-host.js";
import { startServer } from "../src/core/serve/server.js";
import { SessionTable } from "../src/core/serve/sessions.js";
import { fixedIdentity, makeRepo, NOW, page } from "./helpers.js";

// The login service's server: several repos on one port, each at /r/<name>/mcp with its own
// identity, sessions and audit log (R12–R14, R17, R18). The repos here are ManagedRepos whose
// start is the test's, as the service's is cli.ts's.

const TOKEN = "t".repeat(43);
const EXT = "abcdefghijklmnopabcdefghijklmnop";

class MemorySink implements AuditSink {
  readonly name = "memory";
  readonly required = true;
  readonly events: AuditEvent[] = [];
  async write(e: AuditEvent): Promise<void> {
    this.events.push(e);
  }
}

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

const ALICE: Identity = { mode: "github", login: "alice", teams: new Set(["x"]), repoAccess: true, canWrite: false };
const BOB: Identity = { mode: "github", login: "bob", teams: new Set(["y"]), repoAccess: true, canWrite: false };

/** A repo holding the page `shared`, team `x` only, titled for its repo, and a page for team `y`. */
function repoFiles(title: string) {
  const repo = makeRepo({
    "knowledge/index.md": page({ id: "index", title: "Index" }),
    "knowledge/shared.md": page({ id: "shared", title, acl: "x" }),
    "knowledge/y-only.md": page({ id: "y-only", title: `${title}, for y`, acl: "y" }),
  });
  cleanups.push(repo.cleanup);
  return repo.root;
}

/** A ManagedRepo whose start opens sessions over `root` as `who`, auditing into its own sink. */
function managed(name: string, root: string, who: Identity, opts: { fail?: () => string | null; clock?: () => number } = {}) {
  const sink = new MemorySink();
  const audit = new AuditLog([sink], { session: `serve-${name}`, server: { version: "test", repo: null, commit: null } }, () => NOW, () => {});
  let starts = 0;
  const host = new ManagedRepo(name, {
    clock: opts.clock,
    start: async (): Promise<Stoppable> => {
      starts++;
      const why = opts.fail?.();
      if (why) throw new Error(why);
      const sessions = new SessionTable({ root, identity: fixedIdentity(who), who, audit, includeQueries: false, now: () => NOW, log: () => {} });
      return { sessions, who, audit, stop: () => sessions.close() };
    },
  });
  return { host, sink, starts: () => starts };
}

async function serveRepos(hosts: RepoHost[], opts: { ask?: Parameters<typeof startServer>[0]["pairing"] } = {}) {
  const s = await startServer({ repos: hosts, port: 0, token: TOKEN, extensions: new Set([EXT]), webRoot: null, log: () => {}, pairing: opts.ask });
  cleanups.push(() => s.close());
  return s;
}

function raw(port: number, opts: { method?: string; path?: string; headers?: Record<string, string>; body?: string }) {
  return new Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: string }>((done, fail) => {
    const req = request({ host: "127.0.0.1", port, method: opts.method ?? "GET", path: opts.path ?? "/", headers: { host: `127.0.0.1:${port}`, ...opts.headers } }, (res) => {
      let body = "";
      res.on("data", (d: Buffer) => (body += d));
      res.on("end", () => done({ status: res.statusCode!, headers: res.headers, body }));
    });
    req.on("error", fail);
    req.end(opts.body);
  });
}

const BEARER = { authorization: `Bearer ${TOKEN}` };
const INIT = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "raw", version: "1" } } });
const MCP_HEADERS = { ...BEARER, "content-type": "application/json", accept: "application/json, text/event-stream" };

async function client(port: number, path: string) {
  const transport = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}${path}`), { requestInit: { headers: BEARER } });
  const c = new Client({ name: "docsworth-web", version: "0.0.1" });
  await c.connect(transport);
  cleanups.push(() => c.close());
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const r = await c.callTool({ name, arguments: args });
    return { isError: Boolean(r.isError), data: r.structuredContent as Record<string, any> };
  };
  return { c, call, transport };
}

describe("several repos on one server: each its own identity (R12, R13)", () => {
  it("reads each repo's own page as its own identity; another's team page reads as an unknown id", async () => {
    const a = managed("a", repoFiles("A's shared page"), ALICE);
    const b = managed("b", repoFiles("B's shared page"), BOB);
    const s = await serveRepos([a.host, b.host]);

    const atA = await client(s.port, "/r/a/mcp");
    expect((await atA.call("read", { id: "shared" })).data.title).toBe("A's shared page");
    const atB = await client(s.port, "/r/b/mcp");
    expect((await atB.call("read", { id: "y-only" })).data.title).toBe("B's shared page, for y");

    // Bob isn't on team x: in repo b, `shared` is exactly as unknown as a made-up id.
    const hidden = await atB.call("read", { id: "shared" });
    const unknown = await atB.call("read", { id: "nope" });
    expect(hidden).toEqual({ isError: true, data: { error: { code: "not_found", message: "no page with id `shared`" } } });
    expect(unknown).toEqual({ isError: true, data: { error: { code: "not_found", message: "no page with id `nope`" } } });
    // And Alice isn't on team y.
    expect((await atA.call("read", { id: "y-only" })).data.error).toEqual({ code: "not_found", message: "no page with id `y-only`" });

    // Each repo's log names its own reader, and holds only its own calls.
    const actors = (sink: MemorySink) => new Set(sink.events.filter((e) => e.kind === "tool_call").map((e) => e.actor?.login));
    expect(actors(a.sink)).toEqual(new Set(["alice"]));
    expect(actors(b.sink)).toEqual(new Set(["bob"]));
  });

  it("finds a session only under the repo it was opened on", async () => {
    const a = managed("a", repoFiles("A"), ALICE);
    const b = managed("b", repoFiles("B"), BOB);
    const s = await serveRepos([a.host, b.host]);
    const opened = await raw(s.port, { method: "POST", path: "/r/a/mcp", headers: MCP_HEADERS, body: INIT });
    const sid = opened.headers["mcp-session-id"] as string;
    expect(sid).toMatch(/^[0-9a-f-]{36}$/);
    const list = JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" });
    const elsewhere = await raw(s.port, { method: "POST", path: "/r/b/mcp", headers: { ...MCP_HEADERS, "mcp-session-id": sid, "mcp-protocol-version": "2025-06-18" }, body: list });
    expect(elsewhere.status).toBe(404);
    expect(JSON.parse(elsewhere.body)).toEqual({ error: { code: "not_found", message: "no such session; it may have expired: start a new one" } });
  });

  it("answers /mcp only with one repo; with several it says to choose, after the token", async () => {
    const a = managed("a", repoFiles("A"), ALICE);
    const b = managed("b", repoFiles("B"), BOB);
    const s = await serveRepos([a.host, b.host]);
    expect((await raw(s.port, { method: "POST", path: "/mcp", headers: { ...MCP_HEADERS, authorization: "Bearer nope" }, body: INIT })).status).toBe(401);
    const r = await raw(s.port, { method: "POST", path: "/mcp", headers: MCP_HEADERS, body: INIT });
    expect([r.status, JSON.parse(r.body)]).toEqual([404, { error: { code: "choose_repo", message: "this server serves several repositories: use /r/<name>/mcp" } }]);

    const one = managed("only", repoFiles("Only"), ALICE);
    const single = await serveRepos([one.host]);
    const atRoot = await client(single.port, "/mcp");
    expect((await atRoot.call("read", { id: "shared" })).data.title).toBe("Only");
  });

  it("refuses an unknown repo after the token, naming it only when it's a name", async () => {
    const a = managed("a", repoFiles("A"), ALICE);
    const s = await serveRepos([a.host]);
    expect((await raw(s.port, { method: "POST", path: "/r/zz/mcp", headers: { ...MCP_HEADERS, authorization: "Bearer nope" }, body: INIT })).status).toBe(401);
    const zz = await raw(s.port, { method: "POST", path: "/r/zz/mcp", headers: MCP_HEADERS, body: INIT });
    expect([zz.status, JSON.parse(zz.body)]).toEqual([404, { error: { code: "unknown_repo", message: "no repository named zz on this server" } }]);
    const odd = await raw(s.port, { method: "POST", path: "/r/a%2Fb/mcp", headers: MCP_HEADERS, body: INIT });
    expect([odd.status, JSON.parse(odd.body)]).toEqual([404, { error: { code: "unknown_repo", message: "no repository named that on this server" } }]);
  });

  it("refuses two repos with one name", async () => {
    const a = managed("a", repoFiles("A"), ALICE);
    const again = managed("a", repoFiles("A"), BOB);
    await expect(startServer({ repos: [a.host, again.host], port: 0, token: TOKEN, extensions: new Set(), webRoot: null })).rejects.toThrow("two repositories are named a");
  });
});

describe("/repos and /connect/issue (R13)", () => {
  it("/repos lists each repo's state, behind Host, Origin and the token", async () => {
    const a = managed("a", repoFiles("A"), ALICE);
    const b = managed("b", repoFiles("B"), BOB, { fail: () => "no access to acme/b with this token (GitHub said 404)" });
    const s = await serveRepos([a.host, b.host]);
    expect((await raw(s.port, { path: "/repos" })).status).toBe(401);
    expect((await raw(s.port, { path: "/repos", headers: { ...BEARER, origin: "https://evil.example" } })).status).toBe(403);
    expect((await raw(s.port, { path: "/repos", headers: { ...BEARER, host: "evil.example" } })).status).toBe(403);
    expect((await raw(s.port, { method: "POST", path: "/repos", headers: BEARER })).status).toBe(405);
    const r = await raw(s.port, { path: "/repos", headers: { ...BEARER, origin: `chrome-extension://${EXT}` } });
    expect(r.status).toBe(200);
    expect(r.headers["cache-control"]).toBe("no-store");
    expect(r.headers["access-control-allow-origin"]).toBe(`chrome-extension://${EXT}`);
    expect(JSON.parse(r.body)).toEqual({
      repos: [
        { name: "a", state: "ready", mode: "github", login: "alice" },
        { name: "b", state: "unavailable", reason: "no access to acme/b with this token (GitHub said 404)" },
      ],
    });
  });

  it("/connect/issue gives a code, behind the token, that /connect trades for the token once", async () => {
    const a = managed("a", repoFiles("A"), ALICE);
    const s = await serveRepos([a.host]);
    expect((await raw(s.port, { method: "POST", path: "/connect/issue" })).status).toBe(401);
    expect((await raw(s.port, { method: "GET", path: "/connect/issue", headers: BEARER })).status).toBe(405);
    const issued = await raw(s.port, { method: "POST", path: "/connect/issue", headers: BEARER });
    expect(issued.headers["cache-control"]).toBe("no-store");
    const { code, expires_in } = JSON.parse(issued.body) as { code: string; expires_in: number };
    expect([code, expires_in]).toEqual([expect.stringMatching(/^[A-Za-z0-9_-]{22}$/), 60]);
    const own = { origin: `http://127.0.0.1:${s.port}`, "content-type": "application/json" };
    const claimed = await raw(s.port, { method: "POST", path: "/connect", headers: own, body: JSON.stringify({ code }) });
    expect(JSON.parse(claimed.body)).toEqual({ token: TOKEN });
    expect((await raw(s.port, { method: "POST", path: "/connect", headers: own, body: JSON.stringify({ code }) })).status).toBe(404);
  });
});

describe("a repo that can't start yet (R14)", () => {
  it("answers 503 with its reason, and starts once a try succeeds", async () => {
    let now = 1_000_000;
    let broken = true;
    const b = managed("b", repoFiles("B"), BOB, { clock: () => now, fail: () => (broken ? "GitHub rejected the token (401)" : null) });
    const s = await serveRepos([b.host]);
    const first = await raw(s.port, { method: "POST", path: "/r/b/mcp", headers: MCP_HEADERS, body: INIT });
    expect([first.status, JSON.parse(first.body)]).toEqual([503, { error: { code: "unavailable", message: "b isn't available: GitHub rejected the token (401)" } }]);
    expect(b.starts()).toBe(1); // the request came within 15 s of the try at start: no new try

    broken = false;
    now += 15_000;
    const atB = await client(s.port, "/r/b/mcp");
    expect((await atB.call("read", { id: "y-only" })).data.title).toBe("B, for y");
    expect(b.starts()).toBe(2);
  });
});

describe("pairing on a server of several repos (R17, R18)", () => {
  const ALLOW: DialogResult = { exitCode: 0, stdout: "Allow\nfalse\n", stderr: "" };

  it("names every repo in the dialog, lets the server's own page pair, and records each step in every started repo's log", async () => {
    const a = managed("a", repoFiles("A"), ALICE);
    const b = managed("b", repoFiles("B"), BOB);
    const shown: string[] = [];
    let answer!: (r: DialogResult) => void;
    const ask = (script: string) => {
      shown.push(script);
      return { done: new Promise<DialogResult>((r) => (answer = r)), kill() {} };
    };
    const s = await serveRepos([a.host, b.host], { ask: { ask } });
    await raw(s.port, { path: "/repos", headers: BEARER }); // both started
    const own = { origin: `http://127.0.0.1:${s.port}`, "content-type": "application/json" };
    const asked = await raw(s.port, { method: "POST", path: "/pair", headers: own, body: "{}" });
    expect(asked.status).toBe(201);
    expect(asked.headers["access-control-allow-origin"]).toBeUndefined();
    const { request: id } = JSON.parse(asked.body) as { request: string };
    // The server's own page, which gets no CORS: the dialog names it as the web app.
    expect(shown[0]).toContain(`Docsworth in your browser asks to connect to Docsworth (2 repositories: \\"a\\", \\"b\\") on port ${s.port}.`);
    answer(ALLOW);
    await new Promise((r) => setImmediate(r));
    const status = await raw(s.port, { method: "POST", path: "/pair/status", headers: own, body: JSON.stringify({ request: id }) });
    expect(JSON.parse(status.body)).toEqual({ state: "approved", token: TOKEN });

    const steps = (sink: MemorySink) => sink.events.filter((e) => e.kind === "pairing").map((e) => [e.actor?.login, e.detail?.step, e.detail?.claimed_origin]);
    const expected = (login: string) => ["requested", "approved", "claimed"].map((step) => [login, step, `http://127.0.0.1:${s.port}`]);
    expect(steps(a.sink)).toEqual(expected("alice"));
    expect(steps(b.sink)).toEqual(expected("bob"));
  });
});

describe("repo names", () => {
  it("are a directory's name in letters, digits and hyphens: never a # or ? in a path", () => {
    expect(["/x/logos-knowledge", "/x/My KB", "/x/my#kb", "/x/my?kb", "/x/a%2Fb", "/x/---", "/x/Ünï", `/x/${"a".repeat(50)}`].map(repoName)).toEqual([
      "logos-knowledge",
      "my-kb",
      "my-kb",
      "my-kb",
      "a-2fb",
      "repo",
      "n",
      "a".repeat(40),
    ]);
  });
});
