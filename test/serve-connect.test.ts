import { request } from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import { LOCAL_IDENTITY } from "../src/core/identity.js";
import { DOCSWORTH_EXTENSION_ID } from "../src/core/serve/auth.js";
import { CODE_TTL_MS, ConnectCodes } from "../src/core/serve/connect.js";
import { type ServeOptions, type Serving, startServer } from "../src/core/serve/server.js";
import { copyAcme, fixedIdentity, NOW } from "./helpers.js";

// The single-use code in the link serve opens, and POST /connect, which trades it for the
// token: for serve's own pages only, once, within a minute.

const TOKEN = "t".repeat(43);
const ALLOWED_ID = "abcdefghijklmnopabcdefghijklmnop";

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

async function serve(extra: Partial<ServeOptions> = {}) {
  const acme = copyAcme();
  cleanups.push(acme.cleanup);
  const logged: string[] = [];
  const s: Serving = await startServer({
    root: acme.root,
    identity: fixedIdentity(LOCAL_IDENTITY),
    who: LOCAL_IDENTITY,
    audit: null,
    includeQueries: false,
    now: () => NOW,
    port: 0,
    token: TOKEN,
    extensions: new Set([ALLOWED_ID]),
    webRoot: null,
    log: (m) => logged.push(m),
    ...extra,
  });
  cleanups.push(() => s.close());
  const own = `http://127.0.0.1:${s.port}`;
  const code = () => new URL(s.connectLink()).hash.slice(3);
  return { s, logged, own, code };
}

type Reply = { status: number; headers: Record<string, string | string[] | undefined>; body: string };

function raw(port: number, opts: { method?: string; headers?: Record<string, string>; body?: string }): Promise<Reply> {
  return new Promise((done, fail) => {
    const req = request({ host: "127.0.0.1", port, method: opts.method ?? "POST", path: "/connect", headers: { host: `127.0.0.1:${port}`, ...opts.headers } }, (res) => {
      let body = "";
      res.on("data", (d: Buffer) => (body += d));
      res.on("end", () => done({ status: res.statusCode!, headers: res.headers, body }));
    });
    req.on("error", fail);
    req.end(opts.body);
  });
}

/** A claim as the app makes it, from `origin` (null: none). */
const claim = (port: number, code: string, origin: string | null, headers: Record<string, string> = {}) =>
  raw(port, { headers: { "content-type": "application/json", ...(origin ? { origin } : {}), ...headers }, body: JSON.stringify({ code }) });

const noCors = (r: Reply) => Object.keys(r.headers).filter((h) => h.startsWith("access-control-"));

describe("ConnectCodes", () => {
  it("claims the outstanding code once, within the minute; then says it was claimed again", () => {
    let now = 1_000;
    const codes = new ConnectCodes(() => now);
    const c = codes.issue();
    expect(c).toMatch(/^[A-Za-z0-9_-]{22}$/);
    now += CODE_TTL_MS;
    expect(codes.claim(c)).toBe("claimed");
    expect(codes.claim(c)).toBe("again");
  });

  it("refuses an expired code, a replaced one, and any other", () => {
    let now = 1_000;
    const codes = new ConnectCodes(() => now);
    const first = codes.issue();
    now += CODE_TTL_MS + 1;
    expect(codes.claim(first)).toBe("unknown");
    const second = codes.issue();
    expect(second).not.toBe(first);
    expect(codes.claim(first)).toBe("unknown");
    expect(codes.claim("x".repeat(22))).toBe("unknown");
    expect(codes.claim("")).toBe("unknown");
    // A refused claim doesn't use the code up.
    expect(codes.claim(second)).toBe("claimed");
  });
});

describe("POST /connect", () => {
  it("trades serve's own link's code for the token once, uncached and without CORS, and says so", async () => {
    const { s, logged, own, code } = await serve();
    const c = code();
    const first = await claim(s.port, c, own);
    expect(first.status).toBe(200);
    expect(JSON.parse(first.body)).toEqual({ token: TOKEN });
    expect(first.headers["cache-control"]).toBe("no-store");
    expect(noCors(first)).toEqual([]);
    expect(logged).toEqual(["the link it opened was claimed"]);

    const again = await claim(s.port, c, own);
    expect(again.status).toBe(404);
    expect(JSON.parse(again.body)).toEqual({ error: { code: "not_found", message: "this link was already used, or has expired" } });
    expect(logged[1]).toBe("the link it opened was used again; reopening it from the browser's history does that, but if the tab it opened first isn't connected, something else took the token: restart with --rotate-token");
  });

  it("answers an unknown code, a malformed one, and one a newer link replaced exactly as a used one", async () => {
    const { s, logged, own, code } = await serve();
    const replaced = code();
    const current = code();
    const answers = await Promise.all([replaced, "x".repeat(22), current.slice(1), `${current}=`, ""].map((c) => claim(s.port, c, own)));
    for (const a of answers) {
      expect(a.status).toBe(404);
      expect(JSON.parse(a.body)).toEqual({ error: { code: "not_found", message: "this link was already used, or has expired" } });
    }
    expect(logged).toEqual([]);
    expect((await claim(s.port, current, own)).status).toBe(200);
  });

  it("takes serve's own pages at 127.0.0.1 or localhost, and refuses every other Origin and a wrong Host, leaving the code unused", async () => {
    const { s, own, code } = await serve();
    const c = code();
    for (const origin of [null, "null", `chrome-extension://${DOCSWORTH_EXTENSION_ID}`, `chrome-extension://${ALLOWED_ID}`, "http://evil.example", "http://127.0.0.1:1", `https://127.0.0.1:${s.port}`]) {
      const r = await claim(s.port, c, origin);
      expect(r.status, String(origin)).toBe(403);
      expect(JSON.parse(r.body).error.code).toBe("forbidden");
      expect(r.body).not.toContain(TOKEN);
      expect(noCors(r)).toEqual([]);
      expect(r.headers.connection).toBe("close");
    }
    const rebound = await claim(s.port, c, own, { host: `evil.example:${s.port}` });
    expect(rebound.status).toBe(403);
    expect((await claim(s.port, c, `http://localhost:${s.port}`, { host: `localhost:${s.port}` })).status).toBe(200);
  });

  it("takes only a small POST", async () => {
    const { s, own, code } = await serve();
    const c = code();
    for (const method of ["GET", "OPTIONS", "PUT"]) {
      const r = await raw(s.port, { method, headers: { origin: own, "access-control-request-method": "POST" } });
      expect(r.status, method).toBe(405);
      expect(noCors(r)).toEqual([]);
    }
    const big = await raw(s.port, { headers: { origin: own, "content-type": "application/json" }, body: JSON.stringify({ code: c, pad: "x".repeat(2048) }) });
    expect(big.status).toBe(413);
    expect(big.headers.connection).toBe("close");
    expect((await claim(s.port, c, own)).status).toBe(200);
  });
});
