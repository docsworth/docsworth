import { createHash, createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import { request } from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import { type AuditEvent, AuditLog, type AuditSink } from "../src/core/audit-log.js";
import { LOCAL_IDENTITY } from "../src/core/identity.js";
import { DOCSWORTH_EXTENSION_ID } from "../src/core/serve/auth.js";
import type { Ask, DialogResult } from "../src/core/serve/dialog.js";
import { type ServeOptions, type Serving, startServer } from "../src/core/serve/server.js";
import { copyAcme, fixedIdentity, NOW } from "./helpers.js";

// The pairing routes over HTTP, against an in-process serve with an injected dialog.

const TOKEN = "t".repeat(43);
const PINNED = `chrome-extension://${DOCSWORTH_EXTENSION_ID}`;
const UNLISTED = "chrome-extension://abcdefghijklmnopabcdefghijklmnop";

class MemorySink implements AuditSink {
  readonly name = "memory";
  readonly required = true;
  readonly events: AuditEvent[] = [];
  failOn: string | null = null;
  async write(e: AuditEvent): Promise<void> {
    if (this.failOn && (e.detail as { step?: string } | undefined)?.step === this.failOn) throw new Error("sink down");
    this.events.push(e);
  }
}

/** A dialog the test answers. */
function fakeDialog() {
  const shown: { script: string; answer: (r: DialogResult) => void; killed: boolean }[] = [];
  const ask: Ask = (script) => {
    let answer!: (r: DialogResult) => void;
    const done = new Promise<DialogResult>((r) => (answer = r));
    const entry = { script, answer, killed: false };
    shown.push(entry);
    return { done, kill: () => void (entry.killed = true) };
  };
  return { ask, shown };
}

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

async function serve(extra: Partial<ServeOptions> & { withDialog?: boolean } = {}) {
  const acme = copyAcme();
  cleanups.push(acme.cleanup);
  const sink = new MemorySink();
  const logged: string[] = [];
  const audit = new AuditLog([sink], { session: "pair-run", server: { version: "test", repo: null, commit: null } }, () => NOW, () => {});
  const dialog = fakeDialog();
  const { withDialog = true, ...rest } = extra;
  const s: Serving = await startServer({
    root: acme.root,
    identity: fixedIdentity(LOCAL_IDENTITY),
    who: LOCAL_IDENTITY,
    audit,
    includeQueries: false,
    now: () => NOW,
    port: 0,
    token: TOKEN,
    extensions: new Set(),
    webRoot: null,
    log: (m) => logged.push(m),
    ...(withDialog ? { pairing: { ask: dialog.ask, label: "acme/knowledge" } } : {}),
    ...rest,
  });
  cleanups.push(() => s.close());
  return { s, sink, logged, dialog };
}

type Reply = { status: number; headers: Record<string, string | string[] | undefined>; body: string; json: () => Record<string, unknown> };

function raw(port: number, opts: { method?: string; path?: string; headers?: Record<string, string>; body?: string; holdBody?: Promise<void> }): Promise<Reply> {
  return new Promise((done, fail) => {
    const req = request({ host: "127.0.0.1", port, method: opts.method ?? "POST", path: opts.path ?? "/pair", headers: { host: `127.0.0.1:${port}`, ...opts.headers } }, (res) => {
      let body = "";
      res.on("data", (d: Buffer) => (body += d));
      res.on("end", () => done({ status: res.statusCode!, headers: res.headers, body, json: () => JSON.parse(body) as Record<string, unknown> }));
    });
    req.on("error", fail);
    if (!opts.holdBody) return void req.end(opts.body);
    req.flushHeaders();
    void opts.holdBody.then(() => req.end(opts.body)).catch(() => {});
  });
}

/** A pairing call from the Docsworth extension (or `origin`). */
const call = (port: number, path: string, body: unknown = {}, origin: string | null = PINNED) =>
  raw(port, { path, headers: { "content-type": "application/json", ...(origin ? { origin } : {}) }, body: JSON.stringify(body) });

const ALLOW: DialogResult = { exitCode: 0, stdout: "Allow\nfalse\n", stderr: "" };
const NOT_NOW: DialogResult = { exitCode: 1, stdout: "", stderr: "0:312: execution error: User canceled. (-128)\n" };
const tick = () => new Promise((r) => setImmediate(r));

describe("the pinned extension id", () => {
  it("is the one the extension's manifest key gives", () => {
    const manifest = JSON.parse(readFileSync("packages/extension/public/manifest.json", "utf8")) as { key: string };
    const hex = createHash("sha256").update(Buffer.from(manifest.key, "base64")).digest("hex").slice(0, 32);
    const id = [...hex].map((c) => String.fromCharCode(97 + parseInt(c, 16))).join("");
    expect(id).toBe(DOCSWORTH_EXTENSION_ID);
  });

  it("reaches /mcp with the token and no --allow-extension; an unlisted extension doesn't", async () => {
    const { s } = await serve();
    const init = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } } });
    const mcp = (origin: string, method = "POST") =>
      raw(s.port, { method, path: "/mcp", headers: { origin, authorization: `Bearer ${TOKEN}`, "content-type": "application/json", accept: "application/json, text/event-stream" }, body: method === "POST" ? init : undefined });
    expect((await mcp(PINNED)).status).toBe(200);
    expect((await mcp(UNLISTED)).status).toBe(403);
    expect((await mcp(UNLISTED, "OPTIONS")).status).toBe(403);
    expect((await raw(s.port, { method: "GET", path: "/", headers: { origin: UNLISTED } })).status).toBe(403);
  });
});

describe("who may call /pair*", () => {
  it("refuses no Origin, an unlisted extension and another site, with 403 and no-store", async () => {
    const { s, dialog } = await serve();
    for (const path of ["/pair", "/pair/status", "/pair/cancel", "/pair/prove"])
      for (const origin of [null, UNLISTED, "https://evil.example", `http://127.0.0.1:${s.port + 1}`, `http://[::1]:${s.port}`]) {
        const r = await call(s.port, path, { nonce: "n".repeat(43) }, origin);
        expect([path, origin, r.status]).toEqual([path, origin, 403]);
        expect(r.headers["cache-control"]).toBe("no-store");
        expect(r.headers["access-control-allow-origin"]).toBeUndefined();
      }
    expect(dialog.shown).toHaveLength(0);
  });

  it("lets in this server's own pages, for the web app's Connect, with no CORS headers", async () => {
    const { s } = await serve();
    for (const origin of [`http://127.0.0.1:${s.port}`, `http://localhost:${s.port}`]) {
      const r = await call(s.port, "/pair/prove", { nonce: "n".repeat(43) }, origin);
      expect([origin, r.status]).toEqual([origin, 200]);
      expect(r.headers["cache-control"]).toBe("no-store");
      expect(r.headers["access-control-allow-origin"]).toBeUndefined();
    }
  });

  it("refuses a foreign Host", async () => {
    const { s } = await serve();
    const r = await raw(s.port, { path: "/pair", headers: { host: "evil.example", origin: PINNED }, body: "{}" });
    expect(r.status).toBe(403);
  });

  it("answers the extension's preflight with CORS and no-store", async () => {
    const { s } = await serve();
    const r = await raw(s.port, { method: "OPTIONS", path: "/pair", headers: { origin: PINNED, "access-control-request-method": "POST" } });
    expect(r.status).toBe(204);
    expect(r.headers["access-control-allow-origin"]).toBe(PINNED);
    expect(r.headers["cache-control"]).toBe("no-store");
  });
});

describe("pairing over HTTP", () => {
  it("asks, shows the dialog naming the extension for this port, and hands the token over once, on Allow alone", async () => {
    const { s, dialog } = await serve();
    const r = await call(s.port, "/pair");
    expect(r.status).toBe(201);
    // The code is still sent, from the alphabet, for an extension built before the dialog lost
    // its field; nothing checks it.
    const { request: id, code, expires_in } = r.json() as { request: string; code: string; expires_in: number };
    expect(code).toMatch(/^[ABCDEFGHJKMNPQRSTUVWXYZ23456789]{4}$/);
    expect(expires_in).toBe(120);
    expect(dialog.shown).toHaveLength(1);
    expect(dialog.shown[0]!.script).toContain(`The Docsworth browser extension asks to connect to`);
    expect(dialog.shown[0]!.script).toContain(`on port ${s.port}.`);
    expect(dialog.shown[0]!.script).not.toContain(code);
    expect((await call(s.port, "/pair/status", { request: id })).json()).toEqual({ state: "pending" });
    dialog.shown[0]!.answer(ALLOW);
    await tick();
    expect((await call(s.port, "/pair/status", { request: id })).json()).toEqual({ state: "approved", token: TOKEN });
    expect((await call(s.port, "/pair/status", { request: id })).status).toBe(404);
  });

  it("gives the token to exactly one of two concurrent status calls", async () => {
    const { s, dialog } = await serve();
    const { request: id } = (await call(s.port, "/pair")).json() as { request: string };
    dialog.shown[0]!.answer(ALLOW);
    await tick();
    const [a, b] = await Promise.all([call(s.port, "/pair/status", { request: id }), call(s.port, "/pair/status", { request: id })]);
    expect([a.status, b.status].sort()).toEqual([200, 404]);
    expect([a, b].filter((x) => x.body.includes(TOKEN))).toHaveLength(1);
  });

  it("is busy while a dialog is open, and a replace closes it", async () => {
    const { s, dialog } = await serve();
    const first = (await call(s.port, "/pair")).json() as { request: string };
    const busy = await call(s.port, "/pair");
    expect(busy.status).toBe(429);
    expect(busy.json()).toMatchObject({ error: { code: "busy" } });
    const second = await call(s.port, "/pair", { replaces: first.request });
    expect(second.status).toBe(201);
    expect(dialog.shown[0]!.killed).toBe(true);
    expect((await call(s.port, "/pair/status", { request: first.request })).json()).toEqual({ state: "cancelled" });
  });

  it("pauses after three ends without approval, saying for how long", async () => {
    const { s, dialog } = await serve();
    for (let i = 0; i < 3; i++) {
      await call(s.port, "/pair");
      dialog.shown[i]!.answer(NOT_NOW);
      await tick();
    }
    const r = await call(s.port, "/pair");
    expect(r.status).toBe(429);
    expect(r.json()).toMatchObject({ error: { code: "too_soon" }, retry_after: 600 });
    expect(r.headers["retry-after"]).toBe("600");
    // A paused serve still proves it holds the token: the paired extension isn't locked out.
    expect((await call(s.port, "/pair/prove", { nonce: "n".repeat(43) })).status).toBe(200);
  });

  it("cancels, and answers an unknown request with 404", async () => {
    const { s, dialog } = await serve();
    const { request: id } = (await call(s.port, "/pair")).json() as { request: string };
    expect((await call(s.port, "/pair/cancel", { request: id })).json()).toEqual({ state: "cancelled" });
    expect(dialog.shown[0]!.killed).toBe(true);
    for (const body of [{ request: "A".repeat(22) }, { request: "__proto__" }, { request: 5 }, {}]) {
      const r = await call(s.port, "/pair/status", body);
      expect(r.status).toBe(404);
      expect(r.json()).toEqual({ error: { code: "not_found", message: "no such pairing request" } });
    }
  });

  it("without a dialog: /pair answers 503, and /pair/prove still works", async () => {
    const { s } = await serve({ withDialog: false });
    const r = await call(s.port, "/pair");
    expect(r.status).toBe(503);
    expect(r.json()).toMatchObject({ error: { code: "cannot_open" } });
    const nonce = "q".repeat(43);
    const p = await call(s.port, "/pair/prove", { nonce });
    expect(p.json()).toEqual({ proof: createHmac("sha256", TOKEN).update(`docsworth-serve-proof:v1:127.0.0.1:${s.port}:${nonce}`).digest("base64url") });
    // A 503 took no slot and doesn't count: five in a row, and still not paused or busy.
    for (let i = 0; i < 5; i++) expect((await call(s.port, "/pair")).status).toBe(503);
  });
});

describe("the proof", () => {
  it("is an HMAC, keyed with the token, over this server's own port and the nonce", async () => {
    const { s } = await serve();
    const nonce = "Zz09_-".padEnd(43, "a");
    const r = await call(s.port, "/pair/prove", { nonce });
    const expected = createHmac("sha256", TOKEN).update(`docsworth-serve-proof:v1:127.0.0.1:${s.port}:${nonce}`).digest("base64url");
    expect(r.json()).toEqual({ proof: expected });
    const elsewhere = createHmac("sha256", TOKEN).update(`docsworth-serve-proof:v1:127.0.0.1:${s.port + 1}:${nonce}`).digest("base64url");
    expect(expected).not.toBe(elsewhere);
  });

  it("refuses a nonce of the wrong shape", async () => {
    const { s } = await serve();
    for (const nonce of ["", "short", "n".repeat(42), "n".repeat(44), "n".repeat(42) + "!", 7]) {
      const r = await call(s.port, "/pair/prove", { nonce });
      expect(r.status).toBe(400);
      expect(r.json()).toMatchObject({ error: { code: "bad_nonce" } });
    }
  });
});

describe("hardening", () => {
  it("refuses a body over 1 KB, and one that arrives too slowly", async () => {
    const { s } = await serve({ pairBodyTimeoutMs: 150 });
    const big = await call(s.port, "/pair", { pad: "x".repeat(2048) });
    expect(big.status).toBe(413);
    const slow = await raw(s.port, { path: "/pair", headers: { origin: PINNED, "content-type": "application/json", "content-length": "2" }, body: "{}", holdBody: new Promise((r) => setTimeout(r, 1000)) });
    expect(slow.status).toBe(408);
  });

  it("refuses a body that isn't a JSON object, and a method that isn't POST", async () => {
    const { s } = await serve();
    for (const body of ["[]", "nope", '"s"', "1"]) expect((await raw(s.port, { path: "/pair", headers: { origin: PINNED }, body })).status).toBe(400);
    expect((await raw(s.port, { method: "GET", path: "/pair", headers: { origin: PINNED } })).status).toBe(405);
  });

  it("sends no-store and CORS on every answer after the Origin gate", async () => {
    const { s, dialog, sink } = await serve({ pairBodyTimeoutMs: 150 });
    const seen = new Map<number, Reply>();
    const keep = (r: Reply) => void seen.set(r.status, r);
    const first = await call(s.port, "/pair"); // 201
    keep(first);
    keep(await call(s.port, "/pair")); // 429
    keep(await call(s.port, "/pair/status", { request: (first.json() as { request: string }).request })); // 200
    keep(await call(s.port, "/pair/prove", { nonce: "x" })); // 400
    keep(await call(s.port, "/pair/status", { request: "A".repeat(22) })); // 404
    keep(await call(s.port, "/pair", { pad: "x".repeat(2048) })); // 413
    keep(await raw(s.port, { path: "/pair", headers: { origin: PINNED, "content-length": "2" }, body: "{}", holdBody: new Promise((r) => setTimeout(r, 1000)) })); // 408
    dialog.shown[0]!.answer(NOT_NOW);
    await tick();
    sink.failOn = "requested";
    keep(await call(s.port, "/pair")); // 500
    const none = await serve({ withDialog: false });
    keep(await call(none.s.port, "/pair")); // 503
    expect([...seen.keys()].sort()).toEqual([200, 201, 400, 404, 408, 413, 429, 500, 503]);
    for (const [status, r] of seen) {
      expect([status, r.headers["cache-control"]]).toEqual([status, "no-store"]);
      expect([status, r.headers["access-control-allow-origin"]]).toEqual([status, PINNED]);
    }
  });
});

describe("the audit log", () => {
  it("records one event per transition, with the claimed origin", async () => {
    const { s, dialog, sink } = await serve();
    const a = (await call(s.port, "/pair")).json() as { request: string; code: string };
    dialog.shown[0]!.answer(ALLOW);
    await tick();
    await call(s.port, "/pair/status", { request: a.request });
    const b = (await call(s.port, "/pair")).json() as { request: string };
    await call(s.port, "/pair/cancel", { request: b.request });
    await tick();
    const steps = sink.events.filter((e) => e.kind === "pairing").map((e) => e.detail);
    expect(steps).toEqual([
      { step: "requested", claimed_origin: PINNED },
      { step: "approved", claimed_origin: PINNED },
      { step: "claimed", claimed_origin: PINNED },
      { step: "requested", claimed_origin: PINNED },
      { step: "cancelled", claimed_origin: PINNED },
    ]);
  });

  it("records no refusal, so a requester can't grow it", async () => {
    const { s, sink } = await serve();
    await call(s.port, "/pair");
    const before = sink.events.length;
    for (let i = 0; i < 100; i++) await call(s.port, "/pair");
    expect(sink.events.length).toBe(before);
  });

  it("never holds the request id, the code, the typed text, the token, or what osascript printed", async () => {
    const { s, dialog, sink, logged } = await serve();
    const a = (await call(s.port, "/pair")).json() as { request: string; code: string };
    dialog.shown[0]!.answer({ exitCode: 0, stdout: "Allow\nfalse\nTYPED_MARKER_9\nSTDOUT_MARKER_9\n", stderr: "STDERR_MARKER_9" });
    await tick();
    const b = (await call(s.port, "/pair")).json() as { request: string; code: string };
    dialog.shown[1]!.answer(ALLOW);
    await tick();
    await call(s.port, "/pair/status", { request: b.request });
    const everything = JSON.stringify(sink.events) + logged.join("\n");
    for (const secret of [a.request, a.code, b.request, b.code, TOKEN, "TYPED_MARKER_9", "STDOUT_MARKER_9", "STDERR_MARKER_9"]) expect([secret, everything.includes(secret)]).toEqual([secret, false]);
  });

  it("fails closed: no dialog when the request can't be recorded, and no token when the claim can't", async () => {
    const { s, dialog, sink } = await serve();
    sink.failOn = "requested";
    const r = await call(s.port, "/pair");
    expect(r.status).toBe(500);
    expect(dialog.shown).toHaveLength(0);
    sink.failOn = "claimed";
    const a = (await call(s.port, "/pair")).json() as { request: string; code: string };
    expect(dialog.shown).toHaveLength(1); // the failed request took no slot
    dialog.shown[0]!.answer(ALLOW);
    await tick();
    const claim = await call(s.port, "/pair/status", { request: a.request });
    expect(claim.status).toBe(500);
    expect(claim.body).not.toContain(TOKEN);
    expect((await call(s.port, "/pair/status", { request: a.request })).status).toBe(404); // dropped, not put back
  });
});
