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
import { CODE_ALPHABET } from "../../../src/core/serve/pairing.js";
import { type Serving, startServer } from "../../../src/core/serve/server.js";
import { copyAcme, fixedIdentity, NOW } from "../../../test/helpers.js";
import { CODE, type ConnectView, Connector, MESSAGES } from "../src/connect.js";
import { prove, provingStoredToken, provingToken, verifyProof } from "../src/prove.js";
import { PAIRED, PAIRING_PREFIX } from "../src/settings.js";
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
  const shown: { answer: (r: DialogResult) => void }[] = [];
  const ask: Ask = () => {
    let answer!: (r: DialogResult) => void;
    const done = new Promise<DialogResult>((r) => (answer = r));
    shown.push({ answer });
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

function connector(server: string, opts: { fetch?: typeof fetch; session?: WatchedArea; tokens?: ReturnType<typeof memoryTokenStore>; now?: () => number } = {}) {
  const session = opts.session ?? new WatchedArea();
  const tokens = opts.tokens ?? memoryTokenStore();
  const views: ConnectView[] = [];
  const c = new Connector({ server, fetch: opts.fetch ?? extFetch(), session, tokens, watch: session.watch, sleep: () => new Promise((r) => setTimeout(r, 5)), now: opts.now }, (v) => views.push(v));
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
const allow = (code: string): DialogResult => ({ exitCode: 0, stdout: `Allow\nfalse\n${code}\n`, stderr: "" });
const NOT_NOW: DialogResult = { exitCode: 1, stdout: "", stderr: "0:312: execution error: User canceled. (-128)\n" };

describe("connecting, against a real serve", () => {
  it("shows the code, and stores the token once the person types it into the dialog", async () => {
    const dialog = fakeDialog();
    const s = await realServe(T1, 0, dialog.ask);
    const k = connector(`http://127.0.0.1:${s.port}`);
    await k.c.connect();
    const waiting = k.last();
    expect(waiting).toMatchObject({ kind: "waiting", port: String(s.port) });
    const code = (waiting as { code: string }).code;
    expect(code).toMatch(CODE);
    dialog.shown[0]!.answer(allow(code));
    await until(() => k.last()?.kind === "connected");
    expect(k.tokens.value).toBe(T1);
    expect(pairings(k.session)).toEqual([]);
    expect(typeof k.session.data.get(PAIRED)).toBe("number");
  });

  it("the extension's alphabet is serve's", () => {
    expect(CODE.source).toBe(`^[${CODE_ALPHABET}]{4}$`);
  });

  it("a rotated serve fails the proof and sees no token; pairing replaces the kept token", async () => {
    const dialog = fakeDialog();
    const rotated = await realServe(T2, 0, dialog.ask);
    const origin = `http://127.0.0.1:${rotated.port}`;
    const tokens = memoryTokenStore(T1);
    expect(await prove(origin, (await tokens.get())!, extFetch())).toBe("unrecognised");
    const k = connector(origin, { tokens });
    await k.c.connect();
    dialog.shown[0]!.answer(allow((k.last() as { code: string }).code));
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
    dialog.shown[0]!.answer(allow((a.last() as { code: string }).code));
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
    ["mismatch", MESSAGES.mismatch, false],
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

  it("refuses a code or a token that isn't the right shape", async () => {
    for (const code of ["K7Q0", "k7q4", "K7Q", "<b>X", "K7Q4K"]) {
      const s = scripted({ "/pair": () => ({ status: 201, body: { request: REQ, code, expires_in: 120 } }) });
      const k = connector(SERVER, { fetch: s.fetch });
      await k.c.connect();
      expect(k.last()).toEqual({ kind: "error", message: MESSAGES.garbled });
    }
    const s = scripted({ "/pair": () => created, "/pair/status": () => ({ status: 200, body: { state: "approved", token: "short" } }) });
    const k = connector(SERVER, { fetch: s.fetch });
    await k.c.connect();
    await until(() => k.last()?.kind === "error");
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
    expect(a.last()).toEqual({ kind: "waiting", code: "BBBB", port: "4747" });
    expect(b.last()).toEqual({ kind: "waiting", code: "BBBB", port: "4747" });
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
    expect(k.views).toContainEqual({ kind: "waiting", code: "BBBB", port: "4747" });
    await until(() => k.last()?.kind === "connected");
    expect(k.views).not.toContainEqual({ kind: "error", message: MESSAGES.interrupted });
    expect(k.tokens.value).toBe("c".repeat(43));
  });

  it("forgets a request past its time, rather than showing a code for a dialog long gone", async () => {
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
      ["mismatch", { kind: "error", message: MESSAGES.mismatch }],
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

  it("keeps the pending request, and shows its code again, when serve couldn't start a new one (its audit log failed)", async () => {
    let asks = 0;
    const s = scripted({
      "/pair": () => (++asks === 1 ? created : { status: 500, body: { error: { code: "audit_unavailable" } } }),
      "/pair/status": () => ({ status: 200, body: { state: "pending" } }),
    });
    const k = connector(SERVER, { fetch: s.fetch });
    await k.c.connect();
    await k.c.connect();
    expect(pairings(k.session)).toEqual([REQ]);
    expect(k.last()).toEqual({ kind: "waiting", code: "K7Q4", port: "4747" });
  });

  it("says it was interrupted when serve forgot the request (it restarted)", async () => {
    const s = scripted({ "/pair": () => created, "/pair/status": () => ({ status: 404, body: { error: { code: "not_found" } } }) });
    const k = connector(SERVER, { fetch: s.fetch });
    await k.c.connect();
    await until(() => k.last()?.kind === "error", 8000);
    expect(k.last()).toEqual({ kind: "error", message: MESSAGES.interrupted });
  }, 10_000);
});
