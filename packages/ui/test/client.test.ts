import { describe, expect, it } from "vitest";
import { DocsworthClient, DocsworthError } from "../src/client.js";

/** A scripted server: answers each JSON-RPC method, and records what was sent. */
function fakeServer(handlers: { [method: string]: (body: any, n: number) => Response | Promise<Response> }) {
  const seen: { method: string; headers: Record<string, string>; body: any }[] = [];
  let sessions = 0;
  const fetchImpl: typeof fetch = async (_url, init) => {
    const headers = Object.fromEntries(Object.entries((init?.headers ?? {}) as Record<string, string>));
    if (init?.method === "DELETE") {
      seen.push({ method: "DELETE", headers, body: null });
      return new Response(null, { status: 200 });
    }
    const body = JSON.parse(String(init?.body));
    seen.push({ method: body.method, headers, body });
    if (body.method === "initialize") {
      sessions++;
      return new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: {} }), { headers: { "mcp-session-id": `s${sessions}`, "content-type": "application/json" } });
    }
    if (body.method === "notifications/initialized") return new Response(null, { status: 202 });
    return handlers[body.method]!(body, seen.length);
  };
  return { fetchImpl, seen, sessions: () => sessions };
}

const json = (status: number, value: object) => new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });
const toolResult = (id: number, result: object) => json(200, { jsonrpc: "2.0", id, result });

describe("DocsworthClient", () => {
  it("opens one session for concurrent calls, and sends the token and session on each", async () => {
    const s = fakeServer({ "tools/call": (b) => toolResult(b.id, { structuredContent: { echo: b.params.name } }) });
    const c = new DocsworthClient({ url: "http://127.0.0.1:4747", token: "tok", fetch: s.fetchImpl });
    const [a, b] = await Promise.all([c.call<{ echo: string }>("ui_overview"), c.call<{ echo: string }>("ui_graph")]);
    expect([a.echo, b.echo]).toEqual(["ui_overview", "ui_graph"]);
    expect(s.sessions()).toBe(1);
    const calls = s.seen.filter((x) => x.method === "tools/call");
    for (const call of calls) expect(call.headers).toMatchObject({ authorization: "Bearer tok", "mcp-session-id": "s1", "mcp-protocol-version": "2025-06-18" });
    expect(s.seen[0]!.body.params.clientInfo.name).toBe("docsworth-web");
  });

  it("throws a tool's structured error with its code and words", async () => {
    const s = fakeServer({ "tools/call": (b) => toolResult(b.id, { isError: true, structuredContent: { error: { code: "not_found", message: "no page with id `x`" } } }) });
    const c = new DocsworthClient({ url: "http://127.0.0.1:4747", token: "t", fetch: s.fetchImpl });
    await expect(c.call("read", { id: "x" })).rejects.toMatchObject({ code: "not_found", message: "no page with id `x`" });
  });

  it("reads a tool the policy disabled (the SDK's plain-text refusal) as forbidden", async () => {
    const s = fakeServer({ "tools/call": (b) => toolResult(b.id, { isError: true, content: [{ type: "text", text: "MCP error -32602: Tool ui_graph disabled" }] }) });
    const c = new DocsworthClient({ url: "http://127.0.0.1:4747", token: "t", fetch: s.fetchImpl });
    const err = await c.call("ui_graph").catch((e: unknown) => e as DocsworthError);
    expect(err).toBeInstanceOf(DocsworthError);
    expect(err).toMatchObject({ code: "forbidden", message: "Tool ui_graph disabled" });
  });

  it("starts a new session once when the server has expired it, and only once", async () => {
    let calls = 0;
    const s = fakeServer({ "tools/call": (b) => (++calls === 1 ? json(404, { error: { code: "not_found", message: "no such session" } }) : toolResult(b.id, { structuredContent: { ok: true } })) });
    const c = new DocsworthClient({ url: "http://127.0.0.1:4747", token: "t", fetch: s.fetchImpl });
    expect(await c.call("ui_overview")).toEqual({ ok: true });
    expect(s.sessions()).toBe(2);
    const always404 = fakeServer({ "tools/call": () => json(404, { error: { code: "not_found", message: "no such session" } }) });
    const d = new DocsworthClient({ url: "http://127.0.0.1:4747", token: "t", fetch: always404.fetchImpl });
    await expect(d.call("ui_overview")).rejects.toMatchObject({ code: "session_expired" });
    expect(always404.sessions()).toBe(2);
  });

  it("ends the tab when a session that answered is lost: nothing is retried in a new one, a write included", async () => {
    // A new session holds none of the reads behind what the tab shows, so it would pass the
    // taint check a tainted tab must fail (docs/security-model.md).
    let expired = false;
    const s = fakeServer({ "tools/call": (b) => (expired ? json(404, { error: { code: "not_found", message: "no such session" } }) : toolResult(b.id, { structuredContent: { ok: true } })) });
    let lost = 0;
    const c = new DocsworthClient({ url: "http://127.0.0.1:4747", token: "t", fetch: s.fetchImpl, onSessionLost: () => lost++ });
    expect(await c.call("ui_page", { id: "security-runbook" })).toEqual({ ok: true });
    expired = true;
    await expect(c.call("draft_page", { title: "x" })).rejects.toMatchObject({ code: "session_expired" });
    expired = false; // even a server that would answer again gets nothing more from this tab
    const sent = s.seen.length;
    await expect(c.call("draft_page", { title: "x" })).rejects.toMatchObject({ code: "session_expired" });
    expect(s.seen.length).toBe(sent);
    expect(s.sessions()).toBe(1);
    expect(lost).toBe(1);
    expect(s.seen.filter((x) => x.body?.params?.name === "draft_page")).toHaveLength(1);
  });

  /**
   * A tab reloaded with a kept session ("old") the server has forgotten. Calls on it can be
   * held, to order an answer from "old" against a call that found "old" gone and started over.
   */
  function rollover() {
    const held = new Map<string, { status: number; release: () => void; done: Promise<void> }>();
    const hold = (tool: string, status: number) => {
      let release!: () => void;
      const done = new Promise<void>((r) => (release = r));
      held.set(tool, { status, release, done });
      return release;
    };
    let releaseInit: (() => void) | null = null;
    let initRequested!: () => void;
    const initSeen = new Promise<void>((r) => (initRequested = r));
    let sessions = 0;
    const sent: { tool: string; session?: string }[] = [];
    const deleted: string[] = [];
    const fetchImpl: typeof fetch = async (_url, init) => {
      const session = ((init?.headers ?? {}) as Record<string, string>)["mcp-session-id"];
      if (init?.method === "DELETE") {
        deleted.push(session!);
        return new Response(null, { status: 200 });
      }
      const body = JSON.parse(String(init?.body));
      if (body.method === "initialize") {
        initRequested();
        if (releaseInit) await new Promise<void>((r) => (releaseInit = r));
        return new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: {} }), { headers: { "mcp-session-id": `s${++sessions}`, "content-type": "application/json" } });
      }
      if (body.method === "notifications/initialized") return new Response(null, { status: 202 });
      sent.push({ tool: body.params.name, session });
      const h = session === "old" ? held.get(body.params.name) : undefined;
      if (h) {
        await h.done;
        return h.status === 200 ? toolResult(body.id, { structuredContent: { from: "old" } }) : json(404, { error: { code: "not_found", message: "no such session" } });
      }
      if (session === "old") return json(404, { error: { code: "not_found", message: "no such session" } });
      return toolResult(body.id, { structuredContent: { from: session } });
    };
    const holdInit = () => {
      releaseInit = () => undefined; // marks the next initialize to wait; replaced by its resolver
      return () => releaseInit!();
    };
    let lost = 0;
    const client = new DocsworthClient({ url: "http://127.0.0.1:4747", token: "t", fetch: fetchImpl, session: "old", onSessionLost: () => lost++ });
    return { client, hold, holdInit, initSeen, sent, deleted, lost: () => lost };
  }

  it("never shows an answer from a session the tab has since left: the tab ends instead", async () => {
    const r = rollover();
    const releaseB = r.hold("ui_overview", 200); // answered on "old", but slowly
    const b = r.client.call("ui_overview");
    expect(await r.client.call("ui_page", { id: "x" })).toEqual({ from: "s1" }); // found "old" gone, started over
    releaseB();
    await expect(b).rejects.toMatchObject({ code: "session_expired" });
    expect(r.lost()).toBe(1);
    await expect(r.client.call("draft_page", { title: "x" })).rejects.toMatchObject({ code: "session_expired" });
    expect(r.sent.filter((x) => x.tool === "draft_page")).toEqual([]);
  });

  it("runs nothing in a new session once an answer from the old one has arrived", async () => {
    const r = rollover();
    const releaseB = r.hold("ui_overview", 200);
    const releaseInit = r.holdInit();
    const b = r.client.call("ui_overview");
    const a = r.client.call("draft_page", { title: "x" }); // "old" gone: waits for a new session
    await r.initSeen;
    releaseB(); // the old session's answer arrives while the new one opens
    await expect(b).rejects.toMatchObject({ code: "session_expired" });
    releaseInit();
    await expect(a).rejects.toMatchObject({ code: "session_expired" });
    expect(r.sent.filter((x) => x.tool === "draft_page" && x.session !== "old")).toEqual([]);
    expect(r.deleted).toEqual(["s1"]); // the session that opened too late is closed
  });

  it("sends nothing for a call whose tab ended between its session and its send", async () => {
    const r = rollover();
    expect(await r.client.call("ui_page", { id: "x" })).toEqual({ from: "s1" });
    const a = r.client.call("draft_page", { title: "x" }); // its session is ready; its send is a turn away
    (r.client as unknown as { end(): void }).end(); // what an answer from a left session does, in that turn
    await expect(a).rejects.toMatchObject({ code: "session_expired" });
    expect(r.sent.filter((x) => x.tool === "draft_page")).toEqual([]);
  });

  it("runs a call refused on a session the tab already left in the current one, without ending the tab", async () => {
    const r = rollover();
    const releaseB = r.hold("ui_overview", 404); // refused on "old", but only after the tab moved on
    const b = r.client.call("ui_overview");
    expect(await r.client.call("ui_page", { id: "x" })).toEqual({ from: "s1" });
    releaseB();
    expect(await b).toEqual({ from: "s1" });
    expect(r.lost()).toBe(0);
  });

  it("keeps a session only once it is acknowledged, closing one that wasn't", async () => {
    let refuseAck = true;
    const s = fakeServer({ "tools/call": (b) => toolResult(b.id, { structuredContent: { ok: true } }) });
    const acking: typeof fetch = async (url, init) => {
      const body = init?.body ? JSON.parse(String(init.body)) : null;
      if (refuseAck && body?.method === "notifications/initialized") {
        refuseAck = false;
        return json(500, { error: { code: "internal", message: "try again" } });
      }
      return s.fetchImpl(url, init);
    };
    const kept: string[] = [];
    const c = new DocsworthClient({ url: "http://127.0.0.1:4747", token: "t", fetch: acking, onSession: (id) => kept.push(id) });
    await expect(c.call("ui_overview")).rejects.toMatchObject({ code: "internal" });
    expect(s.seen.at(-1)).toMatchObject({ method: "DELETE", headers: { "mcp-session-id": "s1" } });
    expect(await c.call("ui_overview")).toEqual({ ok: true });
    const inits = s.seen.filter((x) => x.method === "initialize");
    expect(inits).toHaveLength(2);
    expect(inits[1]!.headers["mcp-session-id"]).toBeUndefined();
    expect(kept).toEqual(["s2"]);
  });

  it("says the link's token was refused on a 401, and lets a later call try again", async () => {
    let refuse = true;
    const fetchImpl: typeof fetch = async (url, init) => {
      if (refuse) return json(401, { error: { code: "unauthorized", message: "a valid bearer token is required" } });
      return fakeServer({ "tools/call": (b) => toolResult(b.id, { structuredContent: { ok: true } }) }).fetchImpl(url, init);
    };
    const c = new DocsworthClient({ url: "http://127.0.0.1:4747", token: "bad", fetch: fetchImpl });
    await expect(c.call("ui_capabilities")).rejects.toMatchObject({ code: "unauthorized" });
    refuse = false;
    await expect(c.call("ui_capabilities")).resolves.toEqual({ ok: true });
  });

  it("tells the host of a 401 on any request, in words for the token's kind (the real run's step 9)", async () => {
    const refusing: typeof fetch = async () => json(401, { error: { code: "unauthorized", message: "a valid bearer token is required" } });
    let told = 0;
    const PERSON = `dwp_${"i".repeat(12)}_${"s".repeat(43)}`;
    const team = new DocsworthClient({ url: "https://docs.example.com", path: "/r/alpha/mcp", token: PERSON, fetch: refusing, onUnauthorized: () => told++ });
    // A person's token was revoked or expired: no `docsworth serve` to open, as there is in local mode.
    await expect(team.call("ui_pages")).rejects.toMatchObject({ code: "unauthorized", message: "the server no longer takes this browser's token: ask its admin for a new invite" });
    expect(told).toBe(1);
    await expect(team.repos()).rejects.toMatchObject({ code: "unauthorized", message: "the server no longer takes this browser's token: ask its admin for a new invite" });
    expect(told).toBe(2);
    const local = new DocsworthClient({ url: "http://127.0.0.1:4747", token: "bad", fetch: refusing, onUnauthorized: () => told++ });
    await expect(local.call("ui_pages")).rejects.toMatchObject({ code: "unauthorized", message: "the server didn't accept this link's token; open the URL `docsworth serve` printed" });
    expect(told).toBe(3);
  });

  it("reuses a session the tab kept, and reports a new one when it has expired", async () => {
    let calls = 0;
    const s = fakeServer({ "tools/call": (b) => (++calls === 1 ? json(404, { error: { code: "not_found", message: "expired" } }) : toolResult(b.id, { structuredContent: { ok: true } })) });
    const kept: string[] = [];
    const c = new DocsworthClient({ url: "http://127.0.0.1:4747", token: "t", fetch: s.fetchImpl, session: "old", onSession: (id) => kept.push(id) });
    expect(await c.call("ui_overview")).toEqual({ ok: true });
    expect(s.seen[0]).toMatchObject({ method: "tools/call", headers: { "mcp-session-id": "old" } }); // no initialize first
    expect(kept).toEqual(["s1"]);
  });

  it("never reuses an id another client sent in the same session, so a reload's calls aren't refused", async () => {
    // A reload, or a remount with the same token, makes a new client for the session the tab
    // kept while calls the one before it sent may still be running; the server refuses a
    // request that reuses the id of one still in flight in its session.
    const inFlight = new Set<unknown>();
    let arrived = 0;
    let release!: () => void;
    const allArrived = new Promise<void>((r) => (release = r));
    const s = fakeServer({
      "tools/call": async (b) => {
        if (++arrived === 4) release();
        if (inFlight.has(b.id)) return json(200, { jsonrpc: "2.0", id: b.id, error: { code: -32600, message: "a request with this id is already in progress" } });
        inFlight.add(b.id);
        await allArrived;
        inFlight.delete(b.id);
        return toolResult(b.id, { structuredContent: { ok: true } });
      },
    });
    const before = new DocsworthClient({ url: "http://127.0.0.1:4747", token: "t", fetch: s.fetchImpl, session: "kept" });
    const after = new DocsworthClient({ url: "http://127.0.0.1:4747", token: "t", fetch: s.fetchImpl, session: "kept" });
    const settled = await Promise.allSettled([before.call("ui_overview"), before.call("ui_tree"), after.call("ui_overview"), after.call("ui_tree")]);
    expect(settled).toEqual(Array(4).fill({ status: "fulfilled", value: { ok: true } }));
    const ids = s.seen.map((x) => x.body.id);
    expect(new Set(ids).size).toBe(4);
  });

  it("recovers from an expired session once for concurrent calls, opening one new session", async () => {
    const s = fakeServer({
      "tools/call": (b) => (b.__session === "old" ? json(404, { error: { code: "not_found", message: "expired" } }) : toolResult(b.id, { structuredContent: { ok: true } })),
    });
    // The fake doesn't see headers in handlers; tag each body with the session it was sent on.
    const tagging: typeof fetch = (url, init) => {
      const headers = (init?.headers ?? {}) as Record<string, string>;
      if (init?.body && typeof init.body === "string") {
        const body = JSON.parse(init.body);
        body.__session = headers["mcp-session-id"];
        init = { ...init, body: JSON.stringify(body) };
      }
      return s.fetchImpl(url, init);
    };
    const c = new DocsworthClient({ url: "http://127.0.0.1:4747", token: "t", fetch: tagging, session: "old" });
    const results = await Promise.all([c.call("ui_capabilities"), c.call("ui_overview"), c.call("ui_graph")]);
    expect(results).toEqual([{ ok: true }, { ok: true }, { ok: true }]);
    expect(s.sessions()).toBe(1);
  });

  it("asks whether the session it showed a page in is still there, and only a server that says it isn't counts as no", async () => {
    let answer: () => Response | Promise<Response> = () => json(200, { jsonrpc: "2.0", id: 1, result: {} });
    const s = fakeServer({ "tools/call": (b) => toolResult(b.id, { structuredContent: {} }), ping: () => answer() });
    let lost = 0;
    const c = new DocsworthClient({ url: "http://127.0.0.1:4747", token: "t", fetch: s.fetchImpl, onSessionLost: () => lost++ });
    expect(await c.sessionLives()).toBe(true); // nothing shown yet, so nothing asked
    expect(s.seen).toEqual([]);
    await c.call("ui_page", { id: "a" });
    expect(await c.sessionLives()).toBe(true);
    expect(s.seen.at(-1)).toMatchObject({ method: "ping", headers: { "mcp-session-id": "s1" } });
    // Offline, or the server busy or broken: it couldn't say.
    answer = () => Promise.reject(new TypeError("Failed to fetch"));
    expect(await c.sessionLives()).toBeUndefined();
    answer = () => json(503, { error: { code: "unavailable", message: "starting" } });
    expect(await c.sessionLives()).toBeUndefined();
    answer = () => json(404, { error: { code: "not_found", message: "no such session" } });
    expect(await c.sessionLives()).toBe(false);
    expect([lost, c.sessionId]).toEqual([0, "s1"]); // asking ends nothing
  });

  it("says a session it already knows is lost isn't there, and asks no one", async () => {
    let gone = false;
    const s = fakeServer({ "tools/call": (b) => (gone ? json(404, {}) : toolResult(b.id, { structuredContent: {} })) });
    const c = new DocsworthClient({ url: "http://127.0.0.1:4747", token: "t", fetch: s.fetchImpl });
    await c.call("ui_page", { id: "a" });
    gone = true;
    await expect(c.call("ui_comment", {})).rejects.toMatchObject({ code: "session_expired" });
    const sent = s.seen.length;
    expect(await c.sessionLives()).toBe(false);
    expect(s.seen.length).toBe(sent);
  });

  it("ends the session with DELETE", async () => {
    const s = fakeServer({ "tools/call": (b) => toolResult(b.id, { structuredContent: {} }) });
    const c = new DocsworthClient({ url: "http://127.0.0.1:4747", token: "t", fetch: s.fetchImpl });
    await c.call("ui_capabilities");
    await c.close();
    expect(s.seen.at(-1)).toMatchObject({ method: "DELETE", headers: { "mcp-session-id": "s1" } });
  });

  it("says no server answered, rather than 'Failed to fetch', and tries again on the next call", async () => {
    const s = fakeServer({ "tools/call": (b) => toolResult(b.id, { structuredContent: { ok: true } }) });
    let down = true;
    const flaky: typeof fetch = (url, init) => (down ? Promise.reject(new TypeError("Failed to fetch")) : s.fetchImpl(url, init));
    const c = new DocsworthClient({ url: "http://127.0.0.1:4747", token: "t", fetch: flaky });
    const e = await c.call("ui_capabilities").then(() => undefined, (err: unknown) => err);
    expect(e).toBeInstanceOf(DocsworthError);
    expect(e).toMatchObject({ code: "unreachable", message: "No docsworth serve answered at http://127.0.0.1:4747. Is it running, on that port?" });
    down = false; // started again
    expect(await c.call("ui_capabilities")).toEqual({ ok: true });
  });

  it("says so for a server that stopped after a session began, too", async () => {
    const s = fakeServer({ "tools/call": (b) => toolResult(b.id, { structuredContent: { ok: true } }) });
    let down = false;
    const flaky: typeof fetch = (url, init) => (down ? Promise.reject(new TypeError("Failed to fetch")) : s.fetchImpl(url, init));
    const c = new DocsworthClient({ url: "http://127.0.0.1:4747", token: "t", fetch: flaky });
    await c.call("ui_capabilities");
    down = true;
    await expect(c.call("ui_overview")).rejects.toMatchObject({ code: "unreachable" });
  });
});

describe("a token resolver", () => {
  it("is asked for the token before every request, the close's DELETE included", async () => {
    const s = fakeServer({ "tools/call": (b) => toolResult(b.id, { structuredContent: { ok: true } }) });
    let asked = 0;
    const c = new DocsworthClient({ url: "http://127.0.0.1:4747", token: async () => `tok${++asked}`, fetch: s.fetchImpl });
    await c.call("ui_overview");
    await c.call("ui_graph");
    await c.close();
    // initialize, notifications/initialized, two calls, and the DELETE: five requests, five asks.
    expect(s.seen.map((x) => x.method)).toEqual(["initialize", "notifications/initialized", "tools/call", "tools/call", "DELETE"]);
    expect(s.seen.map((x) => x.headers.authorization)).toEqual(["Bearer tok1", "Bearer tok2", "Bearer tok3", "Bearer tok4", "Bearer tok5"]);
  });

  it("sends nothing when it throws, and its error reaches the caller as itself", async () => {
    const s = fakeServer({ "tools/call": (b) => toolResult(b.id, { structuredContent: { ok: true } }) });
    const c = new DocsworthClient({
      url: "http://127.0.0.1:4747",
      token: async () => {
        throw new DocsworthError("unrecognised", "the server didn't prove it holds this token");
      },
      fetch: s.fetchImpl,
    });
    await expect(c.call("ui_overview")).rejects.toMatchObject({ code: "unrecognised" });
    expect(s.seen).toEqual([]);
  });

  it("says its session once a call was answered in it, and pings that session without running a tool", async () => {
    const s = fakeServer({ "tools/call": (b) => toolResult(b.id, { structuredContent: {} }), ping: (b) => json(200, { jsonrpc: "2.0", id: b.id, result: {} }) });
    const c = new DocsworthClient({ url: "http://127.0.0.1:4747", token: "t", fetch: s.fetchImpl });
    expect(c.sessionId).toBeNull();
    await c.ping(); // no session yet: nothing sent
    expect(s.seen).toEqual([]);
    await c.call("ui_capabilities");
    expect(c.sessionId).toBe("s1");
    await c.ping();
    expect(s.seen.at(-1)).toMatchObject({ method: "ping", headers: { "mcp-session-id": "s1" } });
    // A session kept from before a reload is said only once a call is answered in it.
    const reloaded = new DocsworthClient({ url: "http://127.0.0.1:4747", token: "t", fetch: s.fetchImpl, session: "s1" });
    expect(reloaded.sessionId).toBeNull();
    await reloaded.call("ui_capabilities");
    expect(reloaded.sessionId).toBe("s1");
  });
});

describe("a person's own routes on a team server (R13, R29)", () => {
  const ORIGIN = "https://docs.example.com";
  const CODE = "AbCdEfGhIjKlMnOp01-_xy";
  /** A server answering one route with `body` (and `status`), recording what was sent. */
  function answering(body: unknown, status = 200) {
    const sent: { url: string; method?: string; auth?: string }[] = [];
    const fetchImpl = (async (url: RequestInfo | URL, init?: RequestInit) => {
      sent.push({ url: String(url), method: init?.method, auth: (init?.headers as Record<string, string>)?.authorization });
      return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
    }) as typeof fetch;
    return { sent, client: new DocsworthClient({ url: ORIGIN, path: "/r/alpha/mcp", token: "dwp_tok", fetch: fetchImpl }) };
  }

  it("asks who the token is at /me, keeping only repos named as names, with an access", async () => {
    const { client, sent } = answering({ login: "alice", repos: [{ name: "alpha", access: "write" }, { name: "../x", access: "read" }, { name: "beta", access: "admin" }] });
    expect(await client.me()).toEqual({ login: "alice", repos: [{ name: "alpha", access: "write" }] });
    expect(sent).toEqual([{ url: `${ORIGIN}/me`, method: "GET", auth: "Bearer dwp_tok" }]);
  });

  it("takes an invite for another browser only as a link to this same server", async () => {
    const ok = answering({ link: `${ORIGIN}/#i=${CODE}`, expires: "2026-11-02T10:10:00.000Z" });
    expect(await ok.client.selfInvite()).toEqual({ link: `${ORIGIN}/#i=${CODE}`, expires: "2026-11-02T10:10:00.000Z" });
    expect(ok.sent).toEqual([{ url: `${ORIGIN}/me/invite`, method: "POST", auth: "Bearer dwp_tok" }]);
    for (const link of [`https://evil.example/#i=${CODE}`, `http://docs.example.com/#i=${CODE}`, `${ORIGIN}/x/#i=${CODE}`, `${ORIGIN}/#i=short`, 42]) {
      const bad = answering({ link, expires: "2026-11-02T10:10:00.000Z" });
      await expect(bad.client.selfInvite(), String(link)).rejects.toMatchObject({ code: "garbled", message: "the server's invite isn't a link to itself" });
    }
  });

  it("says a token the server no longer takes is to be replaced by a new invite", async () => {
    const { client } = answering({ error: { code: "unauthorized", message: "a valid bearer token is required" } }, 401);
    await expect(client.me()).rejects.toMatchObject({ code: "unauthorized", message: "the server no longer takes this browser's token: ask its admin for a new invite" });
  });
});
