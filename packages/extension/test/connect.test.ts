// @vitest-environment node
// (No DOM is needed; and in-process serve's MCP transport needs Node's own web globals, not happy-dom's.)
import { createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer, request, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { DocsworthClient } from "@docsworth/ui";
import { afterEach, describe, expect, it } from "vitest";
import { LOCAL_IDENTITY } from "../../../src/core/identity.js";
import { DOCSWORTH_EXTENSION_ID } from "../../../src/core/serve/auth.js";
import type { Ask, DialogResult } from "../../../src/core/serve/dialog.js";
import { type Serving, startServer } from "../../../src/core/serve/server.js";
import { copyAcme, fixedIdentity, NOW } from "../../../test/helpers.js";
import { type ConnectView, Connector, MESSAGES } from "../src/connect.js";
import type { FromBrowser } from "../src/from-browser.js";
import { prove, provingStoredToken, provingToken, verifyProof } from "../src/prove.js";
import { PAIRED, PAIRING_PREFIX, saveSettings } from "../src/settings.js";
import { memoryTokenStore } from "../src/token-store.js";
import { FakeArea } from "./fake-chrome.js";

// Pairing and the proof, from the extension's side: against a real serve (in-process, with
// an injected dialog, so no real dialog is ever shown) and against fake servers that record
// every Authorization header they're sent.

const PINNED = `chrome-extension://${DOCSWORTH_EXTENSION_ID}`;
const T1 = "a".repeat(43);
const T2 = "b".repeat(43);

/** fetch over node:http, with the Origin Chrome sends for the extension's own pages. */
function extFetch(origin = PINNED): typeof fetch {
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input instanceof Request ? input.url : input));
    const headers = { ...((init?.headers as Record<string, string>) ?? {}), origin, host: url.host };
    return new Promise<Response>((resolve, reject) => {
      // agent: false, a connection each: a pooled one would outlive a server the test stops.
      const req = request({ host: url.hostname, port: url.port, path: url.pathname + url.search, method: init?.method ?? "GET", headers, agent: false }, (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => {
          const h = new Headers();
          for (const [k, v] of Object.entries(res.headers)) if (typeof v === "string") h.set(k, v);
          resolve(new Response(res.statusCode === 204 || chunks.length === 0 ? null : Buffer.concat(chunks), { status: res.statusCode, headers: h }));
        });
      });
      req.on("error", () => reject(new TypeError("Failed to fetch")));
      init?.signal?.addEventListener("abort", () => (req.destroy(), reject(new DOMException("aborted", "AbortError"))));
      req.end(init?.body as string | undefined);
    });
  }) as typeof fetch;
}

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

function fakeDialog() {
  const shown: { script: string; answer: (r: DialogResult) => void }[] = [];
  const ask: Ask = (script) => {
    let answer!: (r: DialogResult) => void;
    const done = new Promise<DialogResult>((r) => (answer = r));
    shown.push({ script, answer });
    return { done, kill: () => undefined };
  };
  return { ask, shown };
}

async function realServe(token: string, port = 0, ask?: Ask): Promise<Serving> {
  const acme = copyAcme();
  cleanups.push(acme.cleanup);
  const s = await startServer({
    root: acme.root,
    identity: fixedIdentity(LOCAL_IDENTITY),
    who: LOCAL_IDENTITY,
    audit: null,
    includeQueries: false,
    now: () => NOW,
    port,
    token,
    extensions: new Set(),
    webRoot: null,
    log: () => {},
    pairing: { ask, label: "acme" },
  });
  cleanups.push(() => s.close());
  return s;
}

/** A fake server that records what it's sent; its handler can change as the test goes. */
async function fakeServer(handle: (path: string, body: string, res: import("node:http").ServerResponse) => void, port = 0) {
  const seen: { path: string; authorization: string | undefined; method: string }[] = [];
  const server: Server = createServer((req, res) => {
    let body = "";
    req.on("data", (d: Buffer) => (body += d));
    req.on("end", () => {
      seen.push({ path: req.url ?? "", authorization: req.headers.authorization, method: req.method ?? "" });
      state.handle(req.url ?? "", body, res);
    });
  });
  const state = { handle };
  await new Promise<void>((r) => server.listen(port, "127.0.0.1", () => r()));
  cleanups.push(() => new Promise((r) => server.close(() => r(undefined))));
  return { server, seen, state, port: (server.address() as AddressInfo).port };
}

const json = (res: import("node:http").ServerResponse, status: number, value: object, headers: Record<string, string> = {}) => {
  res.writeHead(status, { "content-type": "application/json", ...headers }).end(JSON.stringify(value));
};
/** Answers /pair/prove as serve would, for `token` on `port`. */
const proving = (token: string, port: () => number) => (path: string, body: string, res: import("node:http").ServerResponse) => {
  if (path === "/pair/prove") {
    const { nonce } = JSON.parse(body) as { nonce: string };
    return json(res, 200, { proof: createHmac("sha256", token).update(`docsworth-serve-proof:v1:127.0.0.1:${port()}:${nonce}`).digest("base64url") });
  }
  json(res, 404, { error: { code: "not_found", message: "nothing here" } });
};

describe("the proof", () => {
  it("is checked with WebCrypto against the shared vector", async () => {
    const v = JSON.parse(readFileSync(`${process.env.DOCSWORTH_REPO_ROOT}test/proof-vector.json`, "utf8")) as { token: string; port: number; nonce: string; proof: string };
    expect(await verifyProof(v.token, String(v.port), v.nonce, v.proof)).toBe(true);
    expect(await verifyProof(v.token, String(v.port + 1), v.nonce, v.proof)).toBe(false);
    expect(await verifyProof(T1, String(v.port), v.nonce, v.proof)).toBe(false);
  });

  it("passes against the real serve that holds the token, and fails against one that doesn't", async () => {
    const s = await realServe(T1);
    const origin = `http://127.0.0.1:${s.port}`;
    expect(await prove(origin, T1, extFetch())).toBe("ok");
    expect(await prove(origin, T2, extFetch())).toBe("unrecognised");
  });

  it("gives up on a listener that accepts the connection and never answers: not running", async () => {
    const f = await fakeServer(() => {}); // takes the request, never answers
    const t0 = Date.now();
    expect(await prove(`http://127.0.0.1:${f.port}`, T1, extFetch(), 200)).toBe("unreachable");
    expect(Date.now() - t0).toBeLessThan(5000);
  });

  it("says nothing is running when nothing answers", async () => {
    const f = await fakeServer(() => {});
    const port = f.port;
    await new Promise((r) => f.server.close(() => r(undefined)));
    expect(await prove(`http://127.0.0.1:${port}`, T1, extFetch())).toBe("unreachable");
  });
});

describe("the token goes only to a server that proves it holds it", () => {
  const client = (port: number, token: string, session: string | null = null) =>
    new DocsworthClient({ url: `http://127.0.0.1:${port}`, token: provingToken(`http://127.0.0.1:${port}`, async () => token, extFetch()), fetch: extFetch(), session });

  it("sends nothing to a server whose proof is wrong, or that has no proof route", async () => {
    for (const handle of [
      (path: string, _b: string, res: import("node:http").ServerResponse) => (path === "/pair/prove" ? json(res, 200, { proof: "x".repeat(43) }) : json(res, 200, {})),
      (_p: string, _b: string, res: import("node:http").ServerResponse) => json(res, 404, {}),
    ]) {
      const f = await fakeServer(handle);
      await expect(client(f.port, T1).call("ui_capabilities")).rejects.toMatchObject({ code: "unrecognised" });
      expect(f.seen.filter((x) => x.authorization)).toEqual([]);
      expect(f.seen.some((x) => x.path === "/pair/prove")).toBe(true);
    }
  });

  it("sends nothing to a program that took over the port mid-session: not the retry, not a call, not the close", async () => {
    let squatting = false;
    const f = await fakeServer((path, body, res) => {
      if (!squatting) {
        if (path === "/pair/prove") return proving(T1, () => f.port)(path, body, res);
        // The real server answered the proof; now it's gone, and this program has the port.
        squatting = true;
        return json(res, 404, { error: { code: "not_found", message: "no such session" } });
      }
      if (path === "/pair/prove") return json(res, 200, { proof: "y".repeat(43) });
      json(res, 200, { jsonrpc: "2.0", id: 1, result: {} }, { "mcp-session-id": "squatter" });
    });
    const c = client(f.port, T1, "kept-session");
    // The first call proves, is sent, gets 404 (the flip), and retries in a new session:
    // that initialize must prove again, fail, and send nothing.
    await expect(c.call("ui_capabilities")).rejects.toMatchObject({ code: "unrecognised" });
    const flip = f.seen.findIndex((x) => x.path === "/mcp");
    expect(f.seen.slice(flip + 1).some((x) => x.path === "/pair/prove")).toBe(true); // the retry proved again
    await expect(c.call("ui_overview")).rejects.toMatchObject({ code: "unrecognised" }); // a separate POST
    const d = client(f.port, T1, "another-kept-session");
    await d.close(); // the DELETE
    expect(f.seen.slice(flip + 1).filter((x) => x.authorization)).toEqual([]);
    expect(f.seen.slice(flip + 1).filter((x) => x.path === "/pair/prove").length).toBeGreaterThanOrEqual(3);
  });

  it("sends nothing to a program relaying the proof to a serve on another port", async () => {
    const real = await realServe(T1);
    const relay = await fakeServer((path, body, res) => {
      if (path !== "/pair/prove") return json(res, 200, {});
      void extFetch()(`http://127.0.0.1:${real.port}/pair/prove`, { method: "POST", headers: { "content-type": "application/json" }, body }).then(async (r) => json(res, r.status, (await r.json()) as object));
    });
    await expect(client(relay.port, T1).call("ui_capabilities")).rejects.toMatchObject({ code: "unrecognised" });
    expect(relay.seen.filter((x) => x.authorization)).toEqual([]);
  });
});

/** The pairing requests stored in an area: their ids. */
const pairings = (area: FakeArea) => [...area.data.keys()].filter((k) => k.startsWith(PAIRING_PREFIX)).map((k) => k.slice(PAIRING_PREFIX.length));

/** storage.session with change notices, as the Connector's watch needs. */
class WatchedArea extends FakeArea {
  private listeners = new Set<(keys: string[]) => void>();
  override async set(items: Record<string, unknown>) {
    await super.set(items);
    for (const l of this.listeners) l(Object.keys(items));
  }
  override async remove(keys: string | string[]) {
    await super.remove(keys);
    for (const l of this.listeners) l(typeof keys === "string" ? [keys] : keys);
  }
  watch = (prefix: string, cb: () => void) => {
    const l = (keys: string[]) => keys.some((k) => k.startsWith(prefix)) && cb();
    this.listeners.add(l);
    return () => this.listeners.delete(l);
  };
}

function connector(
  server: string,
  opts: { fetch?: typeof fetch; session?: WatchedArea; tokens?: ReturnType<typeof memoryTokenStore>; now?: () => number; fromBrowser?: (signal: AbortSignal) => Promise<FromBrowser> } = {},
) {
  const session = opts.session ?? new WatchedArea();
  const tokens = opts.tokens ?? memoryTokenStore();
  const views: ConnectView[] = [];
  const c = new Connector(
    { server, fetch: opts.fetch ?? extFetch(), session, tokens, watch: session.watch, sleep: () => new Promise((r) => setTimeout(r, 5)), now: opts.now, fromBrowser: opts.fromBrowser },
    (v) => views.push(v),
  );
  cleanups.push(() => c.stop());
  return { c, views, session, tokens, last: () => views.at(-1) };
}

const until = async (check: () => boolean, ms = 3000) => {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error("timed out");
    await new Promise((r) => setTimeout(r, 5));
  }
};
const ALLOW: DialogResult = { exitCode: 0, stdout: "Allow\nfalse\n", stderr: "" };
const NOT_NOW: DialogResult = { exitCode: 1, stdout: "", stderr: "0:312: execution error: User canceled. (-128)\n" };

describe("connecting, against a real serve", () => {
  it("waits, and stores the token once the person clicks Allow in the dialog, which names the extension", async () => {
    const dialog = fakeDialog();
    const s = await realServe(T1, 0, dialog.ask);
    const k = connector(`http://127.0.0.1:${s.port}`);
    await k.c.connect();
    expect(k.last()).toEqual({ kind: "waiting", port: String(s.port) });
    expect(dialog.shown[0]!.script).toContain("The Docsworth browser extension asks to connect to");
    dialog.shown[0]!.answer(ALLOW);
    await until(() => k.last()?.kind === "connected");
    expect(k.tokens.value).toBe(T1);
    expect(pairings(k.session)).toEqual([]);
    expect(typeof k.session.data.get(PAIRED)).toBe("number");
  });

  it("a rotated serve fails the proof and sees no token; pairing replaces the kept token", async () => {
    const dialog = fakeDialog();
    const rotated = await realServe(T2, 0, dialog.ask);
    const origin = `http://127.0.0.1:${rotated.port}`;
    const tokens = memoryTokenStore(T1);
    expect(await prove(origin, (await tokens.get())!, extFetch())).toBe("unrecognised");
    const k = connector(origin, { tokens });
    await k.c.connect();
    dialog.shown[0]!.answer(ALLOW);
    await until(() => k.last()?.kind === "connected");
    expect(tokens.value).toBe(T2);
  });

  it("the kept token, refused by a server that can't prove, works again once its own serve is back on the port", async () => {
    const tokens = memoryTokenStore(T1);
    // A server holding another token takes the port: the proof fails, and it never sees T1.
    let otherPort = 0;
    const other = await fakeServer(proving(T2, () => otherPort));
    otherPort = other.port;
    const at = `http://127.0.0.1:${other.port}`;
    const kept = () => new DocsworthClient({ url: at, token: provingStoredToken(at, tokens, extFetch()), fetch: extFetch() });
    await expect(kept().call("ui_capabilities")).rejects.toMatchObject({ code: "unrecognised" });
    expect(other.seen.filter((x) => x.authorization)).toEqual([]);
    // It goes, and serve with T1 is back on the same port: the same kept token proves, and works.
    await new Promise((r) => other.server.close(() => r(undefined)));
    await realServe(T1, other.port);
    expect(await prove(at, (await tokens.get())!, extFetch())).toBe("ok");
    const caps = await kept().call<{ mode: string }>("ui_capabilities");
    expect(caps.mode).toBe("local");
    expect(tokens.value).toBe(T1); // no pairing was needed
  });

  it("two pages follow the same request, even one opened before it was made, and both end up connected", async () => {
    const dialog = fakeDialog();
    const s = await realServe(T1, 0, dialog.ask);
    const origin = `http://127.0.0.1:${s.port}`;
    const session = new WatchedArea();
    const tokens = memoryTokenStore();
    const a = connector(origin, { session, tokens });
    const b = connector(origin, { session, tokens }); // already open: it only learns of the request by the watch
    await a.c.connect();
    await until(() => b.last()?.kind === "waiting");
    expect(b.last()).toEqual(a.last());
    dialog.shown[0]!.answer(ALLOW);
    await until(() => a.last()?.kind === "connected" && b.last()?.kind === "connected");
    expect(tokens.value).toBe(T1);
    expect(pairings(session)).toEqual([]);
  });

  it("says when the person chose Not now", async () => {
    const dialog = fakeDialog();
    const s = await realServe(T1, 0, dialog.ask);
    const k = connector(`http://127.0.0.1:${s.port}`);
    await k.c.connect();
    dialog.shown[0]!.answer(NOT_NOW);
    await until(() => k.last()?.kind === "error");
    expect(k.last()).toEqual({ kind: "error", message: MESSAGES.notNow });
    expect(k.tokens.value).toBeNull();
  });
});

/** A scripted serve: each route's answers, in order. */
type Answer = { status: number; body?: object } | "down";
function scripted(routes: Record<string, (body: Record<string, unknown>) => Answer | Promise<Answer>>) {
  const calls: { path: string; body: Record<string, unknown> }[] = [];
  const f = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = new URL(String(input)).pathname;
    const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
    calls.push({ path, body });
    const r = (await routes[path]?.(body)) ?? { status: 404, body: {} };
    if (r === "down") throw new TypeError("Failed to fetch");
    return new Response(JSON.stringify(r.body ?? {}), { status: r.status, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  return { fetch: f, calls };
}
const SERVER = "http://127.0.0.1:4747";
const REQ = "R".repeat(22);
const created = { status: 201, body: { request: REQ, code: "K7Q4", expires_in: 120 } };

describe("connecting, one case at a time", () => {
  const status = (state: string, extra: object = {}) => ({ "/pair": () => created, "/pair/status": () => ({ status: 200, body: { state, ...extra } }) });

  for (const [state, message, advanced] of [
    ["declined", MESSAGES.notNow, false],
    ["expired", MESSAGES.timedOut, false],
    ["failed", MESSAGES.cannotShow, true],
  ] as const)
    it(`says so when the request ends ${state}`, async () => {
      const s = scripted(status(state));
      const k = connector(SERVER, { fetch: s.fetch });
      await k.c.connect();
      await until(() => k.last()?.kind === "error");
      expect(k.last()).toEqual({ kind: "error", message, ...(advanced ? { advanced: true } : {}) });
      expect(pairings(k.session)).toEqual([]);
    });

  it("says so when Docsworth isn't running, when a dialog is open, when paused, and when there's no dialog", async () => {
    const cases: [ReturnType<typeof scripted>, ConnectView][] = [
      [scripted({ "/pair": () => "down" }), { kind: "error", message: MESSAGES.notRunning }],
      [scripted({ "/pair": () => ({ status: 429, body: { error: { code: "busy" } } }) }), { kind: "error", message: MESSAGES.busy }],
      [scripted({ "/pair": () => ({ status: 429, body: { error: { code: "too_soon" }, retry_after: 540 } }) }), { kind: "error", message: MESSAGES.paused(540) }],
      [scripted({ "/pair": () => ({ status: 503, body: { error: { code: "cannot_open" } } }) }), { kind: "error", message: MESSAGES.cannotShow, advanced: true }],
    ];
    for (const [s, view] of cases) {
      const k = connector(SERVER, { fetch: s.fetch });
      await k.c.connect();
      expect(k.last()).toEqual(view);
    }
    expect(MESSAGES.paused(540)).toBe("Connecting is paused for 9 minutes after several tries. You can still paste the link under Advanced.");
  });

  it("ignores whatever code serve sends, or none, and shows none of it; refuses a request id or a token that isn't the right shape", async () => {
    for (const code of ["K7Q4", "K7Q0", "<b>X", undefined]) {
      const s = scripted({ "/pair": () => ({ status: 201, body: { request: REQ, code, expires_in: 120 } }), "/pair/status": () => ({ status: 200, body: { state: "pending" } }) });
      const k = connector(SERVER, { fetch: s.fetch });
      await k.c.connect();
      expect(k.last()).toEqual({ kind: "waiting", port: "4747" });
      expect(JSON.stringify(k.views)).not.toContain(String(code));
      await k.c.cancel();
    }
    const badId = scripted({ "/pair": () => ({ status: 201, body: { request: "short", code: "K7Q4", expires_in: 120 } }) });
    const bad = connector(SERVER, { fetch: badId.fetch });
    await bad.c.connect();
    expect(bad.last()).toEqual({ kind: "error", message: MESSAGES.garbled });
    const s = scripted({ "/pair": () => created, "/pair/status": () => ({ status: 200, body: { state: "approved", token: "short" } }) });
    const k = connector(SERVER, { fetch: s.fetch });
    await k.c.connect();
    await until(() => k.last()?.kind === "error");
    expect(k.last()).toEqual({ kind: "error", message: MESSAGES.garbled });
    expect(k.tokens.value).toBeNull();
  });

  it("keeps only a serve token from pairing: a person's (a team server's) is garbled there", async () => {
    const s = scripted({ "/pair": () => created, "/pair/status": () => ({ status: 200, body: { state: "approved", token: `dwp_${"i".repeat(12)}_${"s".repeat(43)}` } }) });
    const k = connector(SERVER, { fetch: s.fetch });
    await k.c.connect();
    await until(() => k.last()?.kind === "error" || k.last()?.kind === "connected"); // either way it ends: then which
    expect(k.last()).toEqual({ kind: "error", message: MESSAGES.garbled });
    expect(k.tokens.value).toBeNull();
  });

  it("a second Connect replaces the pending request; one while the first is asking is ignored", async () => {
    const s = scripted({ "/pair": () => created, "/pair/status": () => ({ status: 200, body: { state: "pending" } }) });
    const k = connector(SERVER, { fetch: s.fetch });
    const first = k.c.connect();
    const ignored = k.c.connect();
    await Promise.all([first, ignored]);
    expect(s.calls.filter((x) => x.path === "/pair")).toHaveLength(1);
    await k.c.connect();
    expect(s.calls.filter((x) => x.path === "/pair").map((x) => x.body)).toEqual([{}, { replaces: REQ }]);
  });

  it("Cancel cancels the request on serve and forgets it", async () => {
    const s = scripted({ "/pair": () => created, "/pair/status": () => ({ status: 200, body: { state: "pending" } }), "/pair/cancel": () => ({ status: 200, body: { state: "cancelled" } }) });
    const k = connector(SERVER, { fetch: s.fetch });
    await k.c.connect();
    await k.c.cancel();
    expect(s.calls.find((x) => x.path === "/pair/cancel")?.body).toEqual({ request: REQ });
    expect(pairings(k.session)).toEqual([]);
    expect(k.last()).toEqual({ kind: "idle" });
  });

  it("keeps polling through a network error, and says it was interrupted once the request would have expired", async () => {
    let t = 0;
    let down = 0;
    const s = scripted({
      "/pair": () => created,
      "/pair/status": () => {
        down++;
        return "down";
      },
    });
    const k = connector(SERVER, { fetch: s.fetch, now: () => t });
    await k.c.connect();
    await until(() => down >= 3);
    expect(k.last()?.kind).toBe("waiting");
    expect(pairings(k.session)).toEqual([REQ]);
    t = 121_000;
    await until(() => k.last()?.kind === "error");
    expect(k.last()).toEqual({ kind: "error", message: MESSAGES.interrupted });
  });

  it("shows the pause, and keeps showing it, when a replace trips it: the old request's poll doesn't overwrite it", async () => {
    let asks = 0;
    const s = scripted({
      "/pair": () => (++asks === 1 ? created : { status: 429, body: { error: { code: "too_soon" }, retry_after: 600 } }),
      "/pair/status": () => ({ status: 200, body: { state: "cancelled" } }),
    });
    const k = connector(SERVER, { fetch: s.fetch });
    await k.c.connect();
    await k.c.connect(); // a replace; serve cancelled the old request and paused
    expect(k.last()).toEqual({ kind: "error", message: MESSAGES.paused(600) });
    await new Promise((r) => setTimeout(r, 60)); // several poll periods
    expect(k.last()).toEqual({ kind: "error", message: MESSAGES.paused(600) });
    expect(pairings(k.session)).toEqual([]);
  });

  it("an old request's last answer never deletes the newer one, and the other page follows the newer one", async () => {
    const OLD = "O".repeat(22);
    const NEW = "N".repeat(22);
    let asks = 0;
    let replaced!: () => void;
    const afterReplace = new Promise<void>((r) => (replaced = r));
    const s = scripted({
      "/pair": () => ({ status: 201, body: { request: ++asks === 1 ? OLD : NEW, code: asks === 1 ? "AAAA" : "BBBB", expires_in: 120 } }),
      // The other page's poll for OLD is answered only once the replace has stored NEW.
      "/pair/status": async (b) => (b.request === OLD ? (await afterReplace, { status: 200, body: { state: "cancelled" } }) : { status: 200, body: { state: "pending" } }),
    });
    const session = new WatchedArea();
    const a = connector(SERVER, { fetch: s.fetch, session });
    const b = connector(SERVER, { fetch: s.fetch, session });
    await a.c.connect();
    await until(() => b.last()?.kind === "waiting"); // the other page follows OLD
    await until(() => s.calls.some((c) => c.path === "/pair/status" && c.body.request === OLD)); // a poll for OLD is in flight
    await a.c.connect(); // replaces OLD with NEW
    replaced();
    await new Promise((r) => setTimeout(r, 60));
    expect(pairings(session)).toEqual([NEW]);
    expect(a.last()).toEqual({ kind: "waiting", port: "4747" });
    expect(b.last()).toEqual({ kind: "waiting", port: "4747" });
  });

  it("an old request serve forgot (it restarted) doesn't overwrite the new one Connect again made", async () => {
    const OLD = "O".repeat(22);
    const NEW = "N".repeat(22);
    let asks = 0;
    let newPolls = 0;
    const s = scripted({
      "/pair": () => ({ status: 201, body: { request: ++asks === 1 ? OLD : NEW, code: asks === 1 ? "AAAA" : "BBBB", expires_in: 120 } }),
      "/pair/status": (b) => {
        if (b.request === OLD) return { status: 404, body: { error: { code: "not_found" } } };
        // NEW is approved on its third poll: the page must still be following it then.
        return ++newPolls < 3 ? { status: 200, body: { state: "pending" } } : { status: 200, body: { state: "approved", token: "c".repeat(43) } };
      },
    });
    const k = connector(SERVER, { fetch: s.fetch });
    await k.c.connect();
    await until(() => s.calls.some((c) => c.path === "/pair/status" && c.body.request === OLD));
    await new Promise((r) => setTimeout(r, 50)); // OLD's loop has its 404, and waits up to 5 s in gone()
    await k.c.connect(); // Connect again
    expect(k.views).toContainEqual({ kind: "waiting", port: "4747" });
    await until(() => k.last()?.kind === "connected");
    expect(k.views).not.toContainEqual({ kind: "error", message: MESSAGES.interrupted });
    expect(k.tokens.value).toBe("c".repeat(43));
  });

  it("forgets a request past its time, rather than waiting on a dialog long gone (a record an earlier build kept, with its code)", async () => {
    const t = 1_000_000;
    const session = new WatchedArea();
    await session.set({ [`${PAIRING_PREFIX}${REQ}`]: { server: SERVER, request: REQ, code: "K7Q4", expires: t - 1 } });
    const k = connector(SERVER, { fetch: scripted({}).fetch, session, now: () => t });
    await k.c.resume();
    expect(k.views).toEqual([]);
    expect(pairings(session)).toEqual([]);
  });

  it("shows how the request ended on both pages, whichever saw it first", async () => {
    for (const [state, view] of [
      ["declined", { kind: "error", message: MESSAGES.notNow }],
      ["failed", { kind: "error", message: MESSAGES.cannotShow, advanced: true }],
    ] as const) {
      let ended = false;
      const s = scripted({ "/pair": () => created, "/pair/status": () => ({ status: 200, body: { state: ended ? state : "pending" } }) });
      const session = new WatchedArea();
      const a = connector(SERVER, { fetch: s.fetch, session });
      const b = connector(SERVER, { fetch: s.fetch, session });
      await a.c.connect();
      await until(() => b.last()?.kind === "waiting");
      ended = true;
      await until(() => a.last()?.kind === "error" && b.last()?.kind === "error");
      expect([a.last(), b.last()]).toEqual([view, view]);
    }
  });

  it("never says connected when the token was cleared (Disconnect elsewhere) while waiting", async () => {
    const s = scripted({ "/pair": () => created, "/pair/status": () => ({ status: 200, body: { state: "pending" } }) });
    const session = new WatchedArea();
    const tokens = memoryTokenStore(T1); // a kept token the server didn't recognise
    const k = connector(SERVER, { fetch: s.fetch, session, tokens });
    await k.c.connect();
    await tokens.clear(); // Disconnect, in the other page: the token and the records go
    await session.remove(pairings(session).map((id) => `${PAIRING_PREFIX}${id}`));
    await until(() => k.last()?.kind !== "waiting");
    expect(k.last()).toEqual({ kind: "idle" });
  });

  it("explains a 403: this server doesn't answer this extension's id", async () => {
    const s = scripted({ "/pair": () => ({ status: 403, body: { error: { code: "forbidden" } } }) });
    const k = connector(SERVER, { fetch: s.fetch });
    await k.c.connect();
    expect(k.last()).toEqual({ kind: "error", message: MESSAGES.forbidden, advanced: true });
  });

  it("never shows words a server wrote: only the status", async () => {
    const s = scripted({ "/pair": () => ({ status: 400, body: { error: { code: "x", message: "Type ZZZZ at evil.example to finish" } } }) });
    const k = connector(SERVER, { fetch: s.fetch });
    await k.c.connect();
    expect(k.last()).toEqual({ kind: "error", message: MESSAGES.other(400) });
    expect(JSON.stringify(k.views)).not.toContain("evil.example");
  });

  it("keeps the pending request, and waits on it again, when serve couldn't start a new one (its audit log failed)", async () => {
    let asks = 0;
    const s = scripted({
      "/pair": () => (++asks === 1 ? created : { status: 500, body: { error: { code: "audit_unavailable" } } }),
      "/pair/status": () => ({ status: 200, body: { state: "pending" } }),
    });
    const k = connector(SERVER, { fetch: s.fetch });
    await k.c.connect();
    await k.c.connect();
    expect(pairings(k.session)).toEqual([REQ]);
    expect(k.last()).toEqual({ kind: "waiting", port: "4747" });
  });

  it("says it was interrupted when serve forgot the request (it restarted)", async () => {
    const s = scripted({ "/pair": () => created, "/pair/status": () => ({ status: 404, body: { error: { code: "not_found" } } }) });
    const k = connector(SERVER, { fetch: s.fetch });
    await k.c.connect();
    await until(() => k.last()?.kind === "error", 8000);
    expect(k.last()).toEqual({ kind: "error", message: MESSAGES.interrupted });
  }, 10_000);
});

// The browser's connection first (spec R1, R5): the hand-off itself (opening the tab, what it
// takes, the proof) is from-browser.test.ts; here it's held and released as each case needs,
// to show what the Connector does with what it gives, and with what happened meanwhile.
describe("connecting from the browser", () => {
  /** A hand-off the test answers: what it gives, whenever the test says. */
  function handoff() {
    const asked: AbortSignal[] = [];
    let answer!: (v: FromBrowser) => void;
    const fn = (signal: AbortSignal) => {
      asked.push(signal);
      return new Promise<FromBrowser>((r) => (answer = r));
    };
    return { fn, asked, answer: (v: FromBrowser) => answer(v) };
  }
  const T1 = "c".repeat(43);
  const T2 = "d".repeat(43);
  const pairCalls = (s: ReturnType<typeof scripted>) => s.calls.filter((x) => x.path === "/pair");

  it("connects with one click when the browser is connected: keeps its token and sets the marker, with no dialog", async () => {
    const s = scripted({ "/pair": () => created });
    const h = handoff();
    const k = connector(SERVER, { fetch: s.fetch, fromBrowser: h.fn });
    const going = k.c.connect();
    await until(() => h.asked.length === 1);
    expect(k.last()).toEqual({ kind: "starting" });
    h.answer(T1);
    await going;
    expect(k.tokens.value).toBe(T1);
    expect(typeof (await k.session.get("paired")).paired).toBe("number");
    expect(k.last()).toEqual({ kind: "connected" });
    expect(pairCalls(s)).toEqual([]);
  });

  it("asks the browser only when the extension keeps no token: a kept one goes to the dialog, as before", async () => {
    const s = scripted({ "/pair": () => created, "/pair/status": () => ({ status: 200, body: { state: "pending" } }) });
    const h = handoff();
    const k = connector(SERVER, { fetch: s.fetch, fromBrowser: h.fn, tokens: memoryTokenStore(T2) });
    void k.c.connect();
    await until(() => h.asked.length > 0 || pairCalls(s).length > 0);
    expect(h.asked).toEqual([]);
    await until(() => k.last()?.kind === "waiting");
    expect(pairCalls(s)).toHaveLength(1);
    expect(k.last()).toEqual({ kind: "waiting", port: "4747" });
  });

  it("says Docsworth isn't running when nothing answers, and asks for no dialog", async () => {
    const s = scripted({ "/pair": () => created });
    const h = handoff();
    const k = connector(SERVER, { fetch: s.fetch, fromBrowser: h.fn });
    const going = k.c.connect();
    await until(() => h.asked.length === 1);
    h.answer("unreachable");
    await going;
    expect(k.last()).toEqual({ kind: "error", message: MESSAGES.notRunning });
    expect(pairCalls(s)).toEqual([]);
  });

  it("goes on to the dialog when the browser gives nothing", async () => {
    const s = scripted({ "/pair": () => created, "/pair/status": () => ({ status: 200, body: { state: "pending" } }) });
    const h = handoff();
    const k = connector(SERVER, { fetch: s.fetch, fromBrowser: h.fn });
    const going = k.c.connect();
    await until(() => h.asked.length === 1);
    h.answer(null);
    await going;
    expect(pairCalls(s).map((c) => c.body)).toEqual([{}]);
    expect(k.last()).toEqual({ kind: "waiting", port: "4747" });
  });

  it("ignores a second click while the browser is asked", async () => {
    const h = handoff();
    const k = connector(SERVER, { fetch: scripted({}).fetch, fromBrowser: h.fn });
    const going = k.c.connect();
    await until(() => h.asked.length === 1);
    await k.c.connect();
    expect(h.asked).toHaveLength(1);
    h.answer(null);
    await going;
  });

  // R5: each ending, with the hand-off then answering a token (one that didn't notice), null,
  // or that nothing answered.
  const name = (late: FromBrowser) => (late === null ? "null" : late === "unreachable" ? "unreachable" : "token");
  for (const late of [T1, null, "unreachable"] as FromBrowser[]) {
    it(`Cancel ends the wait: its signal aborts, and a late ${name(late)} keeps nothing, starts no dialog and says nothing`, async () => {
      const s = scripted({ "/pair": () => created });
      const h = handoff();
      const k = connector(SERVER, { fetch: s.fetch, fromBrowser: h.fn });
      const going = k.c.connect();
      await until(() => h.asked.length === 1);
      await k.c.cancel();
      expect(h.asked[0]!.aborted).toBe(true);
      h.answer(late);
      await going;
      expect(k.tokens.value).toBeNull();
      expect(pairCalls(s)).toEqual([]);
      expect(k.last()).toEqual({ kind: "idle" });
    });

    it(`the page going ends the wait: a late ${name(late)} keeps nothing, starts no dialog and shows nothing`, async () => {
      const s = scripted({ "/pair": () => created });
      const h = handoff();
      const k = connector(SERVER, { fetch: s.fetch, fromBrowser: h.fn });
      const going = k.c.connect();
      await until(() => h.asked.length === 1);
      k.c.stop();
      const shown = k.views.length;
      expect(h.asked[0]!.aborted).toBe(true);
      h.answer(late);
      await going;
      expect(k.tokens.value).toBeNull();
      expect(pairCalls(s)).toEqual([]);
      expect(k.views).toHaveLength(shown);
    });

    if (late !== "unreachable")
    it(`another page's Disconnect meanwhile wins: a ${name(late)} after it keeps nothing and starts no dialog`, async () => {
      const s = scripted({ "/pair": () => created });
      const h = handoff();
      const k = connector(SERVER, { fetch: s.fetch, fromBrowser: h.fn });
      const going = k.c.connect();
      await until(() => h.asked.length === 1);
      await k.tokens.clear(); // the options page's Disconnect: the store's generation moves on
      h.answer(late);
      await going;
      expect(k.tokens.value).toBeNull();
      expect(pairCalls(s)).toEqual([]);
      expect(k.last()).toEqual({ kind: "idle" });
    });
  }

  for (const ending of ["Cancel", "the page going"] as const)
    it(`${ending} while it checks, after the browser gave nothing, whether another page changed anything: no dialog`, async () => {
      const s = scripted({ "/pair": () => created });
      const h = handoff();
      const tokens = memoryTokenStore();
      const k = connector(SERVER, { fetch: s.fetch, fromBrowser: h.fn, tokens });
      const snapshot = tokens.snapshot;
      let reads = 0;
      tokens.snapshot = async () => {
        if (++reads === 2) void (ending === "Cancel" ? k.c.cancel() : k.c.stop()); // just as it reads the store again
        return snapshot();
      };
      const going = k.c.connect();
      await until(() => h.asked.length === 1);
      h.answer(null);
      await going;
      expect(reads).toBe(2);
      expect(pairCalls(s)).toEqual([]);
    });

  it("Cancel while the dialog it replaces is being closed: the browser's token isn't kept", async () => {
    let k!: ReturnType<typeof connector>;
    const s = scripted({
      "/pair": () => created,
      "/pair/status": () => ({ status: 200, body: { state: "pending" } }),
      "/pair/cancel": () => (void k.c.cancel(), { status: 200, body: { state: "cancelled" } }),
    });
    const h = handoff();
    k = connector(SERVER, { fetch: s.fetch, fromBrowser: h.fn });
    const first = k.c.connect();
    await until(() => h.asked.length === 1);
    h.answer(null);
    await first;
    const again = k.c.connect();
    await until(() => h.asked.length === 2);
    const generation = k.tokens.generation;
    h.answer(T1);
    await again;
    expect(k.tokens.value).toBeNull();
    expect(k.tokens.generation).toBe(generation); // never saved, rather than saved and undone
    expect(await k.session.get("paired")).toEqual({});
  });

  /** A gate a test opens: `wait()` resolves once `open()` is called. */
  function gate() {
    let open!: () => void;
    const p = new Promise<void>((r) => (open = r));
    return { wait: () => p, open: () => open() };
  }

  for (const ending of ["Cancel", "the page going"] as const)
    it(`${ending} while the browser's token is being saved: the save is undone, and no marker is set`, async () => {
      const tokens = memoryTokenStore();
      const saved = gate();
      const setIf = tokens.setIf;
      tokens.setIf = async (g, t) => {
        const r = await setIf(g, t); // committed
        await saved.wait(); // and its answer not back yet
        return r;
      };
      const h = handoff();
      const k = connector(SERVER, { fetch: scripted({}).fetch, fromBrowser: h.fn, tokens });
      const going = k.c.connect();
      await until(() => h.asked.length === 1);
      h.answer(T1);
      await until(() => tokens.value === T1);
      if (ending === "Cancel") await k.c.cancel();
      else k.c.stop();
      saved.open();
      await going;
      expect(tokens.value).toBeNull();
      expect(await k.session.get("paired")).toEqual({});
      expect(k.views).not.toContainEqual({ kind: "connected" });
    });

  for (const ending of ["Cancel", "the page going"] as const)
    it(`${ending} while the marker is written: the save is undone, the marker moves again, and it never says Connected`, async () => {
      const marked = gate();
      const session = new WatchedArea();
      const set = session.set.bind(session);
      let markers = 0;
      session.set = async (items) => {
        await set(items);
        if ("paired" in items && ++markers === 1) await marked.wait(); // written, its answer not back
      };
      const h = handoff();
      const k = connector(SERVER, { fetch: scripted({}).fetch, fromBrowser: h.fn, session });
      const going = k.c.connect();
      await until(() => h.asked.length === 1);
      h.answer(T1);
      await until(() => markers === 1);
      if (ending === "Cancel") await k.c.cancel();
      else k.c.stop();
      marked.open();
      await going;
      expect(k.tokens.value).toBeNull();
      expect(markers).toBe(2); // pages that started over on the first start over again
      expect(k.views).not.toContainEqual({ kind: "connected" });
    });

  it("an undone save leaves a token another page saved after it", async () => {
    const tokens = memoryTokenStore();
    const saved = gate();
    const setIf = tokens.setIf;
    tokens.setIf = async (g, t) => {
      const r = await setIf(g, t);
      await saved.wait();
      return r;
    };
    const h = handoff();
    const k = connector(SERVER, { fetch: scripted({}).fetch, fromBrowser: h.fn, tokens });
    const going = k.c.connect();
    await until(() => h.asked.length === 1);
    h.answer(T1);
    await until(() => tokens.value === T1);
    await k.c.cancel();
    await tokens.set(T2); // the other page connects in between
    saved.open();
    await going;
    expect(tokens.value).toBe(T2);
  });

  it("Cancel while the fallback asks serve for a dialog: the request it made is cancelled, and nothing waits on it", async () => {
    const asked = gate();
    const s = scripted({
      "/pair": async () => (await asked.wait(), created),
      "/pair/status": () => ({ status: 200, body: { state: "pending" } }),
      "/pair/cancel": () => ({ status: 200, body: { state: "cancelled" } }),
    });
    const h = handoff();
    const k = connector(SERVER, { fetch: s.fetch, fromBrowser: h.fn });
    const going = k.c.connect();
    await until(() => h.asked.length === 1);
    h.answer(null);
    await until(() => pairCalls(s).length === 1);
    await k.c.cancel(); // nothing stored yet for it to cancel
    asked.open();
    await going;
    expect(s.calls.filter((c) => c.path === "/pair/cancel").map((c) => c.body)).toEqual([{ request: REQ }]);
    expect(pairings(k.session)).toEqual([]);
    expect(k.last()).toEqual({ kind: "idle" });
    expect(k.views).not.toContainEqual({ kind: "waiting", port: "4747" });
  });

  // The reads just before POST /pair (the kept token, then the pairing records): another page's
  // Disconnect, or the page going, during either asks for no dialog.
  for (const during of ["the token's read", "the records' read"] as const)
    for (const what of ["another page's Disconnect", "the page going"] as const)
      it(`${what} during ${during} before the fallback's dialog: none is asked for`, async () => {
        const tokens = memoryTokenStore();
        const session = new WatchedArea();
        const s = scripted({ "/pair": () => created });
        const h = handoff();
        let k!: ReturnType<typeof connector>;
        let answered = false;
        const happen = async () => {
          if (!answered) return;
          answered = false; // once
          if (what === "the page going") k.c.stop();
          else await tokens.clear();
        };
        if (during === "the token's read") {
          const get = tokens.get;
          tokens.get = async () => (await happen(), get());
        } else {
          const getKeys = session.getKeys.bind(session);
          session.getKeys = async () => (await happen(), getKeys());
        }
        k = connector(SERVER, { fetch: s.fetch, fromBrowser: h.fn, tokens, session });
        const going = k.c.connect();
        await until(() => h.asked.length === 1);
        answered = true;
        h.answer(null);
        await going;
        expect(answered).toBe(false); // it happened
        expect(pairCalls(s)).toEqual([]);
        expect(pairings(session)).toEqual([]);
      });

  it("Cancel while it reads the store after serve made the dialog: it stays cancelled, not waiting", async () => {
    const tokens = memoryTokenStore();
    const s = scripted({
      "/pair": () => created,
      "/pair/status": () => ({ status: 200, body: { state: "pending" } }),
      "/pair/cancel": () => ({ status: 200, body: { state: "cancelled" } }),
    });
    const h = handoff();
    const k = connector(SERVER, { fetch: s.fetch, fromBrowser: h.fn, tokens });
    const snapshot = tokens.snapshot;
    let reads = 0;
    let read!: () => void;
    tokens.snapshot = async () => {
      // The third read is the one after the 201: Cancel lands while it's out.
      if (++reads === 3) await new Promise<void>((r) => ((read = r), void k.c.cancel().then(() => read())));
      return snapshot();
    };
    const going = k.c.connect();
    await until(() => h.asked.length === 1);
    h.answer(null);
    await going;
    expect(reads).toBe(3);
    expect(k.last()).toEqual({ kind: "idle" });
    expect(k.views).not.toContainEqual({ kind: "waiting", port: "4747" });
    expect(pairings(k.session)).toEqual([]);
  });

  it("Cancel just before the fallback asks for a dialog: none is asked for", async () => {
    const tokens = memoryTokenStore();
    const s = scripted({ "/pair": () => created });
    const h = handoff();
    let k!: ReturnType<typeof connector>;
    const get = tokens.get;
    tokens.get = async () => (void k.c.cancel(), get()); // the read just before POST /pair
    k = connector(SERVER, { fetch: s.fetch, fromBrowser: h.fn, tokens });
    const going = k.c.connect();
    await until(() => h.asked.length === 1);
    h.answer(null);
    await going;
    expect(pairCalls(s)).toEqual([]);
  });

  it("the page going while the fallback asks for a dialog leaves that dialog to the other page, as before", async () => {
    const asked = gate();
    const s = scripted({ "/pair": async () => (await asked.wait(), created), "/pair/cancel": () => ({ status: 200, body: {} }) });
    const h = handoff();
    const k = connector(SERVER, { fetch: s.fetch, fromBrowser: h.fn });
    const going = k.c.connect();
    await until(() => h.asked.length === 1);
    h.answer(null);
    await until(() => pairCalls(s).length === 1);
    k.c.stop();
    asked.open();
    await going;
    expect(pairings(k.session)).toEqual([REQ]); // the other page follows it
    expect(s.calls.filter((c) => c.path === "/pair/cancel")).toEqual([]);
  });

  it("another page's connection meanwhile wins: its token stays", async () => {
    const h = handoff();
    const k = connector(SERVER, { fetch: scripted({}).fetch, fromBrowser: h.fn });
    const going = k.c.connect();
    await until(() => h.asked.length === 1);
    await k.tokens.set(T2); // the panel connected by the dialog, or a pasted link
    h.answer(T1);
    await going;
    expect(k.tokens.value).toBe(T2);
    expect(k.last()).toEqual({ kind: "idle" });
  });

  it("a Disconnect while the fall-through's POST /pair is in flight cancels the request it made, so its dialog closes", async () => {
    const tokens = memoryTokenStore();
    const s = scripted({
      "/pair": async () => {
        await tokens.clear(); // another page disconnects while serve opens the dialog
        return created;
      },
      "/pair/cancel": () => ({ status: 200, body: { state: "cancelled" } }),
    });
    const h = handoff();
    const k = connector(SERVER, { fetch: s.fetch, fromBrowser: h.fn, tokens });
    const going = k.c.connect();
    await until(() => h.asked.length === 1);
    h.answer(null);
    await going;
    expect(s.calls.find((c) => c.path === "/pair/cancel")?.body).toEqual({ request: REQ });
    expect(pairings(k.session)).toEqual([]);
    expect(k.last()).toEqual({ kind: "idle" });
  });

  it("Connect again while the dialog waits, then the browser connects: the dialog is cancelled before the marker panels reload on", async () => {
    const order: string[] = [];
    const s = scripted({
      "/pair": () => created,
      "/pair/status": () => ({ status: 200, body: { state: "pending" } }),
      "/pair/cancel": () => (order.push("cancel"), { status: 200, body: { state: "cancelled" } }),
    });
    const session = new WatchedArea();
    const set = session.set.bind(session);
    session.set = async (items) => (Object.keys(items).includes("paired") && order.push("paired"), set(items));
    const h = handoff();
    const k = connector(SERVER, { fetch: s.fetch, fromBrowser: h.fn, session });
    const first = k.c.connect();
    await until(() => h.asked.length === 1);
    h.answer(null);
    await first;
    expect(pairings(session)).toEqual([REQ]);
    const again = k.c.connect();
    await until(() => h.asked.length === 2);
    h.answer(T1);
    await again;
    expect(order).toEqual(["cancel", "paired"]);
    expect(pairings(session)).toEqual([]);
    expect(k.tokens.value).toBe(T1);
    expect(k.last()).toEqual({ kind: "connected" });
  });
});

// Team mode's adversarial review, round 7: pairing's approval against a team join in another page
// (the options page's own saves are local-writes.test.tsx's). The dialog's token is kept only if no
// page saved or forgot a token after this page read the store (at its click, or as it began to
// follow another page's dialog), and never over a team's token: a person's token is revoked only
// where it's known, so one written over would stay live on its server with no one holding it.
describe("pairing's approval, against a team join in another page", () => {
  const TEAM_ORIGIN = "https://docs.example.com";
  const PERSON = `dwp_${"i".repeat(12)}_${"s".repeat(43)}`;
  /** Another options page joins a team's server: what its join keeps (replaceKept's save). */
  const join = async (k: ReturnType<typeof connector>) => {
    await saveSettings({ local: new FakeArea(), session: k.session }, k.tokens, TEAM_ORIGIN, PERSON);
    return k.tokens.value;
  };

  for (const page of ["the page that clicked Connect", "a page following another page's dialog"] as const)
    for (const when of ["after this page read the store", "before it, the page about to reload for it"] as const)
      it(`keeps nothing when another page joins a team's server ${when}: ${page}`, async () => {
        let approved = false;
        const s = scripted({ "/pair": () => created, "/pair/status": () => ({ status: 200, body: approved ? { state: "approved", token: T1 } : { state: "pending" } }) });
        const k = connector(SERVER, { fetch: s.fetch, tokens: memoryTokenStore(T2) }); // a kept token serve didn't recognise: Connect asks for the dialog
        let joined: string | null = null;
        if (when.startsWith("before")) joined = await join(k);
        if (page === "the page that clicked Connect") await k.c.connect();
        else {
          // Another page's request, stored as it stores it; this page finds it as it opens.
          await k.session.set({ [`${PAIRING_PREFIX}${REQ}`]: { server: SERVER, request: REQ, expires: Date.now() + 120_000 } });
          await k.c.resume();
        }
        expect(k.last()).toEqual({ kind: "waiting", port: "4747" });
        if (when.startsWith("after")) joined = await join(k);
        approved = true;
        await until(() => k.last()?.kind !== "waiting");
        expect(k.tokens.value).toBe(joined);
        expect(k.last()).toEqual({ kind: "error", message: MESSAGES.changed });
        expect(pairings(k.session)).toEqual([]);
      });
});
