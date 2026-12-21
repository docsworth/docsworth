// @vitest-environment node
import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import { DOCSWORTH_EXTENSION_ID } from "../../../src/core/serve/auth.js";
import { DOCSWORTH_EXTENSION_ID as SHARED_ID } from "@docsworth/ui/link";
import { type ExternalListener, type FromBrowserDeps, tokenFromBrowser } from "../src/from-browser.js";

// The extension's side of the hand-off (spec R1, R3, R4, R5): Connect opens the web app at
// `#extension` in a background tab and takes a token only from that tab, its top frame, at
// exactly the server's origin, in exactly the message's shape, and only once the server proves
// it holds it. Every refusal below differs from the accepted message in that one condition, and
// carries a token that would prove: so deleting the guard it names makes its test fail. The
// real Chrome's side is chrome.e2e.test.ts.

const SERVER = "http://127.0.0.1:4747";
const T1 = "a".repeat(43);
const T2 = "b".repeat(43);

type Sender = chrome.runtime.MessageSender;
const from = (tab: number, extra: Partial<Sender> = {}): Sender => ({ tab: { id: tab } as chrome.tabs.Tab, frameId: 0, origin: SERVER, url: `${SERVER}/`, ...extra });
const message = (token: string | null = T1) => ({ kind: "docsworth-browser-token", token });

/**
 * A fetch that answers as serve holding `held` would: `HEAD /` with its web app (or, "no app",
 * a 404, as a serve with none built answers), and /pair/prove; or is down, or never answers.
 */
function serve(held: string | null, mode: "up" | "no app" | "down" | "hang" = "up"): typeof fetch & { proofs: number } {
  const f = (async (input: RequestInfo | URL, init?: RequestInit) => {
    f.proofs++;
    if (mode === "down") throw new TypeError("Failed to fetch");
    if (mode === "hang")
      return new Promise<Response>((_, reject) => init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError"))));
    if (init?.method === "HEAD") {
      expect(new URL(String(input)).href).toBe(`${SERVER}/`);
      return new Response(null, { status: mode === "no app" ? 404 : 200 });
    }
    expect(new URL(String(input)).href).toBe(`${SERVER}/pair/prove`);
    const { nonce } = JSON.parse(String(init?.body)) as { nonce: string };
    const proof = held ? createHmac("sha256", held).update(`docsworth-serve-proof:v1:127.0.0.1:4747:${nonce}`).digest("base64url") : "x".repeat(43);
    return new Response(JSON.stringify({ proof }), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch & { proofs: number };
  f.proofs = 0;
  return f;
}

/**
 * Chrome's tabs and onMessageExternal. `app` is what the opened tab does once it exists (the web
 * app sending its message), given the tab's id; it runs after `create` has returned, unless
 * `early` makes it send first.
 */
function browser(app: (tabId: number, send: (msg: unknown, sender: Sender) => void) => void = () => {}, opts: { early?: boolean } = {}) {
  const listeners = new Set<ExternalListener>();
  const created: { url: string; active: boolean; windowId?: number }[] = [];
  const removed: number[] = [];
  let next = 100;
  const send = (msg: unknown, sender: Sender) => {
    for (const l of [...listeners]) (l as (m: unknown, s: Sender, reply: () => void) => void)(msg, sender, b.replies);
  };
  const b = {
    listeners,
    created,
    removed,
    replies: Object.assign(() => void b.replied++, {}) as () => void,
    replied: 0,
    tabs: {
      create: async (props: { url: string; active: boolean; windowId?: number }) => {
        const id = next++;
        created.push(props);
        if (opts.early) app(id, send);
        else setTimeout(() => app(id, send), 0);
        return { id };
      },
      remove: async (id: number): Promise<void> => void removed.push(id),
    },
    external: { addListener: (l: ExternalListener) => void listeners.add(l), removeListener: (l: ExternalListener) => void listeners.delete(l) },
  };
  return b;
}

const deps = (b: ReturnType<typeof browser>, f: typeof globalThis.fetch, extra: Partial<FromBrowserDeps> = {}): FromBrowserDeps => ({
  server: SERVER,
  fetch: f,
  tabs: b.tabs,
  external: b.external,
  timeoutMs: 200,
  checkMs: 200,
  ...extra,
});

describe("the hand-off's contract", () => {
  it("names core's extension id: the web app sends to the id serve lets in", () => {
    expect(SHARED_ID).toBe(DOCSWORTH_EXTENSION_ID);
  });
});

describe("taking the browser's token", () => {
  it("opens the app at #extension in a background tab, takes the token it sends, proved, then closes the tab and stops listening", async () => {
    const b = browser((id, send) => send(message(), from(id)));
    const f = serve(T1);
    expect(await tokenFromBrowser(deps(b, f), new AbortController().signal)).toBe(T1);
    expect(b.created).toEqual([{ url: `${SERVER}/#extension`, active: false }]);
    expect(b.removed).toEqual([100]);
    expect(b.listeners.size).toBe(0);
    expect(f.proofs).toBe(2); // the check that serve has its web app, then the proof of the token
    expect(b.replied).toBe(0); // it never answers the page
  });

  it("opens the tab in the window it's given: the panel's", async () => {
    const b = browser((id, send) => send(message(), from(id)));
    await tokenFromBrowser(deps(b, serve(T1), { windowId: 7 }), new AbortController().signal);
    expect(b.created).toEqual([{ url: `${SERVER}/#extension`, active: false, windowId: 7 }]);
  });

  it("takes a message that came before the tab's id was known, once it's checked against it", async () => {
    const b = browser((id, send) => send(message(), from(id)), { early: true });
    expect(await tokenFromBrowser(deps(b, serve(T1)), new AbortController().signal)).toBe(T1);
  });

  const refused: [string, (id: number) => [unknown, Sender]][] = [
    ["another tab", (id) => [message(), from(id + 1)]],
    ["a message from no tab", (id) => [message(), { ...from(id), tab: undefined }]],
    ["a subframe", (id) => [message(), from(id, { frameId: 3 })]],
    ["another port's origin", (id) => [message(), from(id, { origin: "http://127.0.0.1:4748" })]],
    ["localhost's origin", (id) => [message(), from(id, { origin: "http://localhost:4747" })]],
    ["no origin", (id) => [message(), from(id, { origin: undefined })]],
    ["an extra key", (id) => [{ ...message(), extra: 1 }, from(id)]],
    ["another kind", (id) => [{ kind: "gmail-context", token: T1 }, from(id)]],
    ["a token of the wrong shape", (id) => [message("a".repeat(42)), from(id)]],
    ["a token that isn't a string", (id) => [{ kind: "docsworth-browser-token", token: 42 }, from(id)]],
  ];
  for (const [what, make] of refused)
    it(`refuses ${what}: nothing kept, the tab closed when the wait is up`, async () => {
      const b = browser((id, send) => send(...make(id)));
      expect(await tokenFromBrowser(deps(b, serve(T1)), new AbortController().signal)).toBeNull();
      expect(b.removed).toEqual([100]);
      expect(b.listeners.size).toBe(0);
    });

  it("goes on at once when the app keeps no token (null), without waiting for the time to be up", async () => {
    const b = browser((id, send) => send(message(null), from(id)));
    const started = Date.now();
    expect(await tokenFromBrowser(deps(b, serve(T1), { timeoutMs: 5000 }), new AbortController().signal)).toBeNull();
    expect(Date.now() - started).toBeLessThan(2000);
    expect(b.removed).toEqual([100]);
  });

  it("keeps nothing the server doesn't prove: a stale token in the browser", async () => {
    const b = browser((id, send) => send(message(T1), from(id)));
    expect(await tokenFromBrowser(deps(b, serve(T2)), new AbortController().signal)).toBeNull();
    expect(b.removed).toEqual([100]);
  });

  it("gives up when the app never answers (no web app, or one from before this change)", async () => {
    const b = browser();
    expect(await tokenFromBrowser(deps(b, serve(T1)), new AbortController().signal)).toBeNull();
    expect(b.removed).toEqual([100]);
    expect(b.listeners.size).toBe(0);
  });

  it("goes to the dialog at once, opening nothing, when serve has no web app (one run from source)", async () => {
    const b = browser((id, send) => send(message(), from(id)));
    const started = Date.now();
    expect(await tokenFromBrowser(deps(b, serve(T1, "no app"), { timeoutMs: 5000 }), new AbortController().signal)).toBeNull();
    expect(Date.now() - started).toBeLessThan(2000);
    expect(b.created).toEqual([]);
    expect(b.listeners.size).toBe(0);
  });

  it("says unreachable, and opens nothing, when serve doesn't answer, or doesn't answer in time", async () => {
    for (const mode of ["down", "hang"] as const) {
      const b = browser((id, send) => send(message(), from(id)));
      expect(await tokenFromBrowser(deps(b, serve(T1, mode)), new AbortController().signal)).toBe("unreachable");
      expect(b.created).toEqual([]);
      expect(b.listeners.size).toBe(0);
    }
  });

  it("falls through, never throws, when a tab can't be made; and keeps a token when the tab was already closed", async () => {
    const noTab = browser();
    noTab.tabs.create = async () => {
      throw new Error("No current window");
    };
    expect(await tokenFromBrowser(deps(noTab, serve(T1)), new AbortController().signal)).toBeNull();
    expect(noTab.listeners.size).toBe(0);

    for (const remove of [async () => Promise.reject(new Error("No tab with id: 100")), () => { throw new Error("No tab with id: 100"); }]) {
      const closed = browser((id, send) => send(message(), from(id)));
      closed.tabs.remove = remove as (id: number) => Promise<void>;
      expect(await tokenFromBrowser(deps(closed, serve(T1)), new AbortController().signal)).toBe(T1);
      expect(closed.listeners.size).toBe(0);
    }
  });
});

describe("a hand-off ended before it's done (R5)", () => {
  it("does nothing when already aborted", async () => {
    const b = browser((id, send) => send(message(), from(id)));
    const ctl = new AbortController();
    ctl.abort();
    expect(await tokenFromBrowser(deps(b, serve(T1)), ctl.signal)).toBeNull();
    expect(b.created).toEqual([]);
  });

  it("ends during the check that serve answers: no tab", async () => {
    const b = browser((id, send) => send(message(), from(id)));
    const ctl = new AbortController();
    const going = tokenFromBrowser(deps(b, serve(T1, "hang"), { checkMs: 3000 }), ctl.signal);
    const started = Date.now();
    setTimeout(() => ctl.abort(), 20);
    expect(await going).toBeNull(); // not "unreachable": the person cancelled
    expect(Date.now() - started).toBeLessThan(2000);
    expect(b.created).toEqual([]);
  });

  it("ends during the wait: the tab closed, the listener gone, a message after it not taken", async () => {
    let late: (() => void) | null = null;
    const b = browser((id, send) => (late = () => send(message(), from(id))));
    const ctl = new AbortController();
    // The wait is 3 s: an abort that didn't end it would return null only then, and fail the time below.
    const going = tokenFromBrowser(deps(b, serve(T1), { timeoutMs: 3000 }), ctl.signal);
    await new Promise((r) => setTimeout(r, 30));
    const aborted = Date.now();
    ctl.abort();
    expect(await going).toBeNull();
    expect(Date.now() - aborted).toBeLessThan(2000); // the abort ended it, not the time being up
    expect(b.removed).toEqual([100]);
    expect(b.listeners.size).toBe(0);
    late!(); // the app answers after all: nobody is listening
  });

  it("closes the tab when the page that asked goes (pagehide), and stops watching for that once it's done", async () => {
    const page = new EventTarget();
    const b = browser(); // the app never answers: the page goes while it waits
    const going = tokenFromBrowser(deps(b, serve(T1), { timeoutMs: 3000, page: page as unknown as Window }), new AbortController().signal);
    await new Promise((r) => setTimeout(r, 30));
    page.dispatchEvent(new Event("pagehide"));
    await new Promise((r) => setTimeout(r, 0));
    expect(b.removed).toEqual([100]); // at once: a page that's going never reaches its finally

    const done = browser((id, send) => send(message(), from(id)));
    const later = new EventTarget();
    expect(await tokenFromBrowser(deps(done, serve(T1), { page: later as unknown as Window }), new AbortController().signal)).toBe(T1);
    later.dispatchEvent(new Event("pagehide"));
    await new Promise((r) => setTimeout(r, 0));
    expect(done.removed).toEqual([100]); // once, by the hand-off itself
    await going;
  });

  it("closes a tab that create gave back after the abort", async () => {
    const b = browser((id, send) => send(message(), from(id)));
    const ctl = new AbortController();
    const create = b.tabs.create;
    b.tabs.create = async (props) => {
      ctl.abort(); // Cancel clicked while Chrome makes the tab
      return create(props);
    };
    expect(await tokenFromBrowser(deps(b, serve(T1)), ctl.signal)).toBeNull();
    expect(b.removed).toEqual([100]);
  });

  it("ends during the proof: nothing returned", async () => {
    const b = browser((id, send) => send(message(), from(id)));
    const ctl = new AbortController();
    const f = serve(T1);
    const proving = (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (f.proofs === 1) ctl.abort(); // the second call is the token's proof
      return f(input, init);
    }) as typeof fetch;
    expect(await tokenFromBrowser(deps(b, proving), ctl.signal)).toBeNull();
  });
});
