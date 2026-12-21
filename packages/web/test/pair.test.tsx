import { describe, expect, it } from "vitest";
import { PAIR_MESSAGES, type PairView, WebConnector } from "../src/pair.js";

// The web app's Connect (R23), against a fake serve: the states it shows, the token it hands
// on, and a request it no longer wants cancelled, however late serve answers.

const REQUEST = "r".repeat(22);
const answer = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

function harness(routes: Record<string, (body: Record<string, unknown>) => Response | Promise<Response>>) {
  const views: PairView[] = [];
  const tokens: string[] = [];
  const calls: [string, Record<string, unknown>][] = [];
  const fetch = (async (path: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body ?? "{}")) as Record<string, unknown>;
    calls.push([path, body]);
    const route = routes[path];
    if (!route) throw new TypeError("Failed to fetch");
    return route(body);
  }) as unknown as typeof globalThis.fetch;
  const c = new WebConnector({ fetch, onView: (v) => views.push(v), onToken: (t) => tokens.push(t), sleep: async () => undefined, pollMs: 0 });
  return { c, views, tokens, calls, fetch };
}

describe("Connect, from the web app (R23)", () => {
  it("waits, polls, and hands the token on once approved, ignoring the code serve still sends", async () => {
    let polls = 0;
    const h = harness({
      "/pair": () => answer(201, { request: REQUEST, code: "AB2C", expires_in: 120 }),
      "/pair/status": () => answer(200, ++polls < 3 ? { state: "pending" } : { state: "approved", token: "t".repeat(43) }),
    });
    await h.c.connect();
    await new Promise((r) => setTimeout(r, 20));
    expect(h.views.slice(0, 2)).toEqual([{ kind: "starting" }, { kind: "waiting" }]);
    expect(h.tokens).toEqual(["t".repeat(43)]);
  });

  it("needs no code at all: a 201 with a request id is enough", async () => {
    const h = harness({ "/pair": () => answer(201, { request: REQUEST, expires_in: 120 }), "/pair/status": () => answer(200, { state: "pending" }) });
    await h.c.connect();
    expect(h.views.slice(0, 2)).toEqual([{ kind: "starting" }, { kind: "waiting" }]);
    h.c.stop();
  });

  it("says why it didn't connect", async () => {
    const cases: [number, unknown, string][] = [
      [503, { error: { code: "cannot_open" } }, PAIR_MESSAGES.cannotShow],
      [429, { error: { code: "busy" } }, PAIR_MESSAGES.busy],
      [429, { error: { code: "too_soon" }, retry_after: 300 }, PAIR_MESSAGES.paused(300)],
      [418, {}, PAIR_MESSAGES.other(418)],
      [201, { request: "short", code: "AB2C" }, PAIR_MESSAGES.garbled],
    ];
    for (const [status, body, message] of cases) {
      const h = harness({ "/pair": () => answer(status, body) });
      await h.c.connect();
      expect(h.views.at(-1)).toEqual({ kind: "error", message });
    }
    const down = harness({});
    await down.c.connect();
    expect(down.views.at(-1)).toEqual({ kind: "error", message: PAIR_MESSAGES.notRunning });
    for (const [state, message] of [["declined", PAIR_MESSAGES.notNow], ["expired", PAIR_MESSAGES.timedOut]] as const) {
      const h = harness({ "/pair": () => answer(201, { request: REQUEST, code: "AB2C" }), "/pair/status": () => answer(200, { state }) });
      await h.c.connect();
      await new Promise((r) => setTimeout(r, 10));
      expect(h.views.at(-1)).toEqual({ kind: "error", message });
    }
  });

  it("cancels a request serve grants after the page left, or after Cancel", async () => {
    for (const end of ["stop", "cancel"] as const) {
      let grant!: () => void;
      const h = harness({
        "/pair": () => new Promise<Response>((r) => (grant = () => r(answer(201, { request: REQUEST, code: "AB2C" })))),
        "/pair/cancel": () => answer(200, { state: "cancelled" }),
        "/pair/status": () => answer(200, { state: "pending" }),
      });
      const connecting = h.c.connect();
      await new Promise((r) => setTimeout(r, 0));
      if (end === "stop") h.c.stop();
      else await h.c.cancel();
      grant();
      await connecting;
      await new Promise((r) => setTimeout(r, 10));
      expect([end, h.calls.map(([p]) => p)]).toEqual([end, ["/pair", "/pair/cancel"]]);
      expect(h.calls[1]![1]).toEqual({ request: REQUEST });
      expect(h.views.some((v) => v.kind === "waiting")).toBe(false);
    }
  });
});

describe("Connect on a page the browser kept (R23)", () => {
  it("works again after the page was hidden and shown again (back/forward cache)", async () => {
    const { render } = await import("preact");
    const { NoToken } = await import("../src/app.js");
    const h = harness({ "/pair": () => answer(201, { request: REQUEST, code: "AB2C" }), "/pair/cancel": () => answer(200, { state: "cancelled" }), "/pair/status": () => answer(200, { state: "pending" }) });
    const root = document.createElement("div");
    document.body.appendChild(root);
    const fetch = h.fetch;
    render(<NoToken connector={(d) => new WebConnector({ fetch, sleep: () => new Promise(() => undefined), ...d })} />, root);
    const connect = () => [...root.querySelectorAll("button")].find((b) => b.textContent === "Connect" || b.textContent === "Connect again")!.click();
    connect();
    await new Promise((r) => setTimeout(r, 10));
    expect(h.calls.map(([p]) => p)).toEqual(["/pair"]);
    window.dispatchEvent(new Event("pagehide")); // the browser keeps the page; it'll be shown again as it was
    await new Promise((r) => setTimeout(r, 10));
    expect(h.calls.map(([p]) => p)).toEqual(["/pair", "/pair/cancel"]);
    connect();
    await new Promise((r) => setTimeout(r, 10));
    expect(h.calls.map(([p]) => p)).toEqual(["/pair", "/pair/cancel", "/pair"]);
    render(null, root);
    root.remove();
  });
});

describe("Connect again, refused (R23)", () => {
  it("keeps following the request serve kept, waiting on it again, and can still cancel it", async () => {
    let n = 0;
    const h = harness({
      "/pair": () => (++n === 1 ? answer(201, { request: REQUEST, code: "AB2C" }) : answer(500, { error: { code: "audit_unavailable" } })),
      "/pair/status": () => answer(200, { state: "pending" }),
      "/pair/cancel": () => answer(200, { state: "cancelled" }),
    });
    const c = new WebConnector({ fetch: h.fetch, onView: (v) => h.views.push(v), onToken: () => undefined, sleep: () => new Promise(() => undefined) });
    await c.connect();
    await c.connect(); // serve couldn't record the replacement, so it kept the first
    expect(h.views.at(-1)).toEqual({ kind: "waiting" });
    expect(h.calls[1]).toEqual(["/pair", { replaces: REQUEST }]);
    await c.cancel();
    expect(h.calls.at(-1)).toEqual(["/pair/cancel", { request: REQUEST }]);
  });

  it("lets go of it when the replacement tripped the pause, which ended it", async () => {
    let n = 0;
    const h = harness({ "/pair": () => (++n === 1 ? answer(201, { request: REQUEST, code: "AB2C" }) : answer(429, { error: { code: "too_soon" }, retry_after: 600 })), "/pair/cancel": () => answer(200, {}) });
    const c = new WebConnector({ fetch: h.fetch, onView: (v) => h.views.push(v), onToken: () => undefined, sleep: () => new Promise(() => undefined) });
    await c.connect();
    await c.connect();
    expect(h.views.at(-1)).toEqual({ kind: "error", message: PAIR_MESSAGES.paused(600) });
    await c.cancel();
    expect(h.calls.map(([p]) => p)).toEqual(["/pair", "/pair"]); // nothing left to cancel
  });
});
