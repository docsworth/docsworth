// @vitest-environment node
// (No DOM is needed; and the in-process team server's MCP transport needs Node's own web globals.)
import { request } from "node:https";
import { DocsworthClient, DocsworthError } from "@docsworth/ui";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { DOCSWORTH_EXTENSION_ID } from "../../../src/core/serve/auth.js";
import { type TeamFixture, teamFixture } from "../../../test/team-fixture.js";
import { prove } from "../src/prove.js";
import { loadSettings, saveSettings } from "../src/settings.js";
import { memoryTokenStore } from "../src/token-store.js";
import { FakeArea } from "./fake-chrome.js";
import { checkTeam, dismissUnrevoked, forgetKept, heldReload, hostPattern, joinTeam, type KeptDeps, noteUnrevoked, replaceKept, revokeTeam, TEAM, teamToken, unrevokedOrigins } from "../src/team.js";

// Joining a team's server from the extension (R30), against a real team server behind an HTTPS
// front: Connect asks Chrome for the origin first, in the click's gesture, then claims the invite
// as the extension; the person's token works on /r/<name>/mcp with no proof; Disconnect revokes
// it. Chrome's own Origin check, CORS and permission prompt are proven in chrome.e2e.test.ts.

let team: TeamFixture;
beforeAll(async () => {
  team = await teamFixture();
}, 30_000);
afterAll(() => team?.close());

/** fetch over node:https, trusting the front, with the Origin Chrome sends for the extension's pages; records each request. */
function extFetch(sent: string[] = []): typeof fetch {
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    sent.push(`${init?.method ?? "GET"} ${url.pathname}`);
    const headers = { ...((init?.headers as Record<string, string>) ?? {}), origin: `chrome-extension://${DOCSWORTH_EXTENSION_ID}`, host: url.host };
    return new Promise<Response>((resolve, reject) => {
      const req = request({ host: url.hostname, port: url.port, path: url.pathname + url.search, method: init?.method ?? "GET", headers, ca: team.cert, agent: false }, (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => {
          const h = new Headers();
          for (const [k, v] of Object.entries(res.headers)) if (typeof v === "string") h.set(k, v);
          resolve(new Response(res.statusCode === 204 || chunks.length === 0 ? null : Buffer.concat(chunks), { status: res.statusCode, headers: h }));
        });
      });
      req.on("error", () => reject(new TypeError("Failed to fetch")));
      req.end(init?.body as string | undefined);
    });
  }) as typeof fetch;
}

/** The token store's value for a person's token: bound to the origin that issued it, as saveSettings keeps it. */
const kept = (token: string, origin = team.origin) => `${origin} ${token}`;

/** A join's Chrome and storage: what was asked, sent and saved, in order. */
function chrome(grant = true) {
  const steps: string[] = [];
  const saved: [string, string][] = [];
  const deps = {
    request: async (origins: string[]) => (steps.push(`permission ${origins.join(" ")}`), grant),
    fetch: extFetch(steps),
    keep: async (server: string, token: string) => (saved.push([server, token]), null),
    label: "Chrome extension",
  };
  return { steps, saved, deps };
}

describe("joining a team's server with an invite (R30)", () => {
  it("asks Chrome for the origin before anything is sent, then claims as the extension and keeps the person's token", async () => {
    const before = team.tokens();
    const { steps, saved, deps } = chrome();
    const r = await joinTeam(` ${team.invite("alice")}\n`, deps);
    expect(r).toEqual({ ok: true, origin: team.origin, login: "alice" });
    expect(steps).toEqual([`permission https://127.0.0.1/*`, "POST /invite/claim"]);
    expect(saved).toHaveLength(1);
    expect(saved[0]![0]).toBe(team.origin);
    expect(saved[0]![1]).toMatch(/^dwp_[A-Za-z0-9_-]{12}_[A-Za-z0-9_-]{43}$/);
    const made = team.tokens().filter((t) => !before.some((b) => b.id === t.id));
    expect(made).toEqual([{ id: saved[0]![1].slice(4, 16), login: "alice", client: "extension", label: "Chrome extension" }]);
  });

  it("sends nothing, and keeps nothing, when Chrome doesn't allow the origin", async () => {
    const { steps, saved, deps } = chrome(false);
    const link = team.invite("bob");
    expect(await joinTeam(link, deps)).toEqual({ ok: false, message: TEAM.denied(new URL(team.origin).host) });
    expect(steps).toEqual([`permission https://127.0.0.1/*`]);
    expect(saved).toEqual([]);
    // Unused: a later Connect that's allowed still claims it.
    expect((await joinTeam(link, chrome().deps)).ok).toBe(true);
  });

  it("asks nothing of Chrome for what isn't an invite link: http, a token, another fragment", async () => {
    for (const bad of [team.invite("bob").replace("https:", "http:"), `${team.origin}/#t=${"t".repeat(43)}`, "dwp_x", `${team.origin}/r/alpha/#i=${"a".repeat(22)}`]) {
      const { steps, saved, deps } = chrome();
      expect(await joinTeam(bad, deps), bad).toEqual({ ok: false, message: TEAM.unreadable });
      expect(steps).toEqual([]);
      expect(saved).toEqual([]);
    }
  });

  it("says an invite was used already, and keeps nothing", async () => {
    const link = team.invite("bob");
    expect((await joinTeam(link, chrome().deps)).ok).toBe(true);
    const again = chrome();
    expect(await joinTeam(link, again.deps)).toEqual({ ok: false, message: TEAM.used });
    expect(again.saved).toEqual([]);
  });

  it("keeps nothing but a person's token: a server answering any other shape is garbled", async () => {
    const answering = (body: unknown) => (async () => new Response(JSON.stringify(body), { status: 200 })) as typeof fetch;
    for (const body of [{ token: "t".repeat(43), login: "alice" }, { token: `dwp_${"i".repeat(12)}_${"s".repeat(43)}` }, { token: `dwp_${"i".repeat(12)}_${"s".repeat(43)}`, login: "<b>x</b>" }]) {
      const saved: unknown[] = [];
      const r = await joinTeam(team.invite("carol"), { request: async () => true, fetch: answering(body), keep: async (...a) => (saved.push(a), null), label: "x" });
      expect(r).toEqual({ ok: false, message: TEAM.garbled });
      expect(saved).toEqual([]);
    }
  });

  it("asks for the host alone, any port, over https", () => {
    expect(hostPattern("https://docs.example.com")).toBe("https://docs.example.com/*");
    expect(hostPattern("https://kb.tail1234.ts.net:8443")).toBe("https://kb.tail1234.ts.net/*");
  });
});

describe("a person's token, once joined (R30)", () => {
  async function joined(login = "alice") {
    const { saved, deps } = chrome();
    expect((await joinTeam(team.invite(login), deps)).ok).toBe(true);
    return saved[0]![1];
  }

  it("reads through /r/<name>/mcp with no proof asked, and the repos are the person's", async () => {
    const token = await joined("alice");
    const sent: string[] = [];
    const tokenFor = teamToken(team.origin, async () => kept(token));
    expect(await new DocsworthClient({ url: team.origin, token: tokenFor, fetch: extFetch(sent) }).repos()).toEqual([{ name: "alpha", state: "ready", access: "write" }]);
    const client = new DocsworthClient({ url: team.origin, path: "/r/alpha/mcp", token: tokenFor, fetch: extFetch(sent), name: "docsworth-extension" });
    const caps = await client.call<{ login: string; mode: string }>("ui_capabilities");
    expect([caps.mode, caps.login]).toEqual(["github", "alice"]);
    await client.close();
    expect(sent.filter((s) => s.includes("/pair/"))).toEqual([]);
  });

  it("says who it is, until it's revoked; Disconnect's revoke takes it on the server", async () => {
    const token = await joined("alice");
    expect(await checkTeam(team.origin, kept(token), extFetch())).toEqual({ state: "ok", login: "alice" });
    const id = token.slice(4, 16);
    expect(team.tokens().map((t) => t.id)).toContain(id);
    expect(await revokeTeam(team.origin, kept(token), extFetch())).toBe(true);
    expect(team.tokens().map((t) => t.id)).not.toContain(id);
    expect(await checkTeam(team.origin, kept(token), extFetch())).toEqual({ state: "unrecognised" });
    expect(await revokeTeam(team.origin, kept(token), extFetch())).toBe(true); // already: a 401
  });

  it("says when the server doesn't answer, and has nothing to ask with no token, or another kind", async () => {
    const down = (async () => Promise.reject(new TypeError("Failed to fetch"))) as typeof fetch;
    const someone = `dwp_${"i".repeat(12)}_${"s".repeat(43)}`;
    expect(await checkTeam(team.origin, kept(someone), down)).toEqual({ state: "unreachable" });
    expect(await revokeTeam(team.origin, kept(someone), down)).toBe(false);
    const sent: string[] = [];
    for (const other of [null, "t".repeat(43), someone, kept(someone, "https://other.example.com")]) {
      expect(await checkTeam(team.origin, other, extFetch(sent)), String(other)).toEqual({ state: "none" });
      expect(await revokeTeam(team.origin, other, extFetch(sent)), String(other)).toBe(true);
    }
    expect(sent).toEqual([]);
  });

  it("is never sent when what's kept isn't a person's token for exactly this server", async () => {
    const someone = `dwp_${"i".repeat(12)}_${"s".repeat(43)}`;
    for (const value of [null, "t".repeat(43), someone, kept(someone, "https://other.example.com"), kept(someone, team.origin.replace(/:\d+$/, ":1"))]) {
      const sent: string[] = [];
      const client = new DocsworthClient({ url: team.origin, path: "/r/alpha/mcp", token: teamToken(team.origin, async () => value), fetch: extFetch(sent) });
      await expect(client.call("ui_capabilities")).rejects.toEqual(new DocsworthError("unauthorized", TEAM.refused(new URL(team.origin).host)));
      expect(sent).toEqual([]);
    }
  });
});

describe("switching from one team server to another (the adversarial review's finding)", () => {
  const A = "https://a.example.com";
  const B = "https://b.example.com";
  const tokenA = `dwp_${"a".repeat(12)}_${"s".repeat(43)}`;
  const tokenB = `dwp_${"b".repeat(12)}_${"s".repeat(43)}`;

  it("never gives B's token to a client still aimed at A, nor to a load that reads A's address, while the switch is half done", async () => {
    const local = new FakeArea();
    const session = new FakeArea();
    const store = memoryTokenStore();
    await saveSettings({ local, session }, store, A, tokenA);
    const forA = teamToken(A, () => store.get()); // a panel open on A
    expect(await forA()).toBe(tokenA);
    // Joining B: the token is written first (a page reloads on the address), then the address.
    const set = local.set.bind(local);
    let release: (() => void) | null = null;
    local.set = async (items) => {
      await new Promise<void>((r) => (release = r));
      return set(items);
    };
    const switching = saveSettings({ local, session }, store, B, tokenB);
    await vi.waitFor(() => expect(release).not.toBeNull());
    await expect(forA()).rejects.toEqual(new DocsworthError("unauthorized", TEAM.refused("a.example.com")));
    expect(await loadSettings({ local }, store)).toEqual({ server: B, token: tokenB, repo: null }); // a panel reloading now: B's own server, never A
    expect(await checkTeam(A, await store.get(), (async () => expect.unreachable("sent to A")) as typeof fetch)).toEqual({ state: "none" });
    release!();
    await switching;
    expect(await loadSettings({ local }, store)).toEqual({ server: B, token: tokenB, repo: null });
    await expect(forA()).rejects.toBeInstanceOf(DocsworthError);
    expect(await teamToken(B, () => store.get())()).toBe(tokenB);
  });

  /** The kept token's Chrome side for replaceKept and forgetKept: a real store and lock, recorded. */
  function keptDeps(over: Partial<KeptDeps> = {}) {
    const local = new FakeArea();
    const session = new FakeArea();
    const store = memoryTokenStore();
    const steps: string[] = [];
    let queue = Promise.resolve();
    const d: KeptDeps = {
      tokens: store,
      fetch: extFetch(steps),
      save: async (server, token) => (steps.push(`save ${server}`), saveSettings({ local, session }, store, server, token)),
      // navigator.locks, as the extension's pages share it: one at a time, in order.
      exclusive: <T,>(fn: () => Promise<T>) => {
        const run = queue.then(fn);
        queue = run.then(
          () => undefined,
          () => undefined,
        );
        return run;
      },
      giveBack: async (origin) => void steps.push(`give back ${origin}`),
      unrevoked: async (origin) => void steps.push(`unrevoked ${origin}`),
      ...over,
    };
    return { d, store, steps, local };
  }
  /** A token for `login` the server issued, claimed as the extension, not yet kept. */
  async function claimed(login: string): Promise<string> {
    let token = "";
    expect((await joinTeam(team.invite(login), { request: async () => true, fetch: extFetch(), keep: async (_o, t) => ((token = t), null), label: "x" })).ok).toBe(true);
    return token;
  }
  const holds = (token: string) => team.tokens().some((t) => t.id === token.slice(4, 16));

  it("keeps a new token in place of what's kept: a team server's revoked at its own origin first", async () => {
    const { d, store, steps } = keptDeps();
    const first = await claimed("alice");
    expect(await replaceKept(d, team.origin, first)).toBeNull();
    expect(await store.get()).toBe(kept(first));
    const second = await claimed("alice");
    steps.length = 0;
    expect(await replaceKept(d, team.origin, second)).toBeNull();
    expect(steps).toEqual(["POST /me/revoke", `save ${team.origin}`]); // same host: its permission stays
    expect([holds(first), holds(second)]).toEqual([false, true]);
    expect(await store.get()).toBe(kept(second));
  });

  it("keeps the new token when the old server couldn't be told to revoke its own, says which, and gives its host back (round 2)", async () => {
    const { d, store, steps } = keptDeps();
    const someone = `dwp_${"a".repeat(12)}_${"s".repeat(43)}`;
    await store.set(kept(someone, "https://a.example.com"));
    d.fetch = (async () => Promise.reject(new TypeError("Failed to fetch"))) as typeof fetch;
    const mine = await claimed("bob");
    expect(await replaceKept(d, team.origin, mine)).toBe("https://a.example.com");
    expect(steps).toEqual(["unrevoked https://a.example.com", "give back https://a.example.com", `save ${team.origin}`]);
    expect(await store.get()).toBe(kept(mine));
    // And a join reports it.
    const r = await joinTeam(team.invite("bob"), { request: async () => true, fetch: extFetch(), keep: async () => "https://a.example.com", label: "x" });
    expect(r).toEqual({ ok: true, origin: team.origin, login: "bob", unrevoked: "https://a.example.com" });
  });

  it("revokes every token displaced when two pages join at once, the revokes slow (round 3)", async () => {
    let slow = 0;
    const real = extFetch();
    const delayed = (async (url: RequestInfo | URL, init?: RequestInit) => (await new Promise((r) => setTimeout(r, 20 * ++slow)), real(url, init))) as typeof fetch;
    const { d, store } = keptDeps({ fetch: delayed });
    const original = await claimed("alice");
    await replaceKept(d, team.origin, original);
    const [one, two] = [await claimed("alice"), await claimed("alice")];
    const results = await Promise.all([replaceKept(d, team.origin, one), replaceKept(d, team.origin, two)]);
    expect(results).toEqual([null, null]);
    // The one kept last works; every other was revoked, not left behind.
    const last = (await store.get())!.split(" ")[1]!;
    expect([one, two]).toContain(last);
    expect([original, one, two].map((t) => [t === last, holds(t)])).toEqual([original, one, two].map((t) => [t === last, t === last]));
  });

  it("Disconnect revokes and forgets, back to this computer's Docsworth; changes nothing when the server can't be told, unless anyway", async () => {
    const { d, store, steps, local } = keptDeps();
    const token = await claimed("alice");
    await replaceKept(d, team.origin, token);
    steps.length = 0;
    const down = { ...d, fetch: (async () => Promise.reject(new TypeError("Failed to fetch"))) as typeof fetch };
    expect(await forgetKept(down, team.origin, false)).toBe(false);
    expect([await store.get(), steps]).toEqual([kept(token), []]);
    expect(await forgetKept(d, team.origin, false)).toBe(true);
    expect(holds(token)).toBe(false);
    expect([await store.get(), Object.fromEntries(local.data)]).toEqual([null, { server: "http://127.0.0.1:4747" }]);
    expect(steps).toEqual(["POST /me/revoke", "save http://127.0.0.1:4747", `give back ${team.origin}`]);
    // Anyway: forgotten though the server couldn't be told.
    const again = await claimed("alice");
    await replaceKept(d, team.origin, again);
    expect(await forgetKept(down, team.origin, true)).toBe(true);
    expect(await store.get()).toBeNull();
  });

  it("keeps every server a switch couldn't revoke at, until dismissed, not only the last (round 5)", async () => {
    const session = new FakeArea();
    const down = (async () => Promise.reject(new TypeError("Failed to fetch"))) as typeof fetch;
    const { d, store } = keptDeps({ fetch: down, unrevoked: (origin) => noteUnrevoked(session, origin) });
    const someone = (c: string) => `dwp_${c.repeat(12)}_${"s".repeat(43)}`;
    await store.set(kept(someone("a"), "https://a.example.com"));
    await replaceKept(d, "https://b.example.com", someone("b")); // A can't be told
    await replaceKept(d, "https://c.example.com", someone("c")); // nor can B
    expect(await unrevokedOrigins(session)).toEqual(["https://a.example.com", "https://b.example.com"]);
    await noteUnrevoked(session, "https://a.example.com"); // once each
    expect(await unrevokedOrigins(session)).toEqual(["https://a.example.com", "https://b.example.com"]);
    session.data.set("unrevoked", ["https://a.example.com", "http://evil.example", 42, "https://x.example.com/path"]);
    expect(await unrevokedOrigins(session)).toEqual(["https://a.example.com"]); // only team origins, as written
    await dismissUnrevoked(session);
    expect(await unrevokedOrigins(session)).toEqual([]);
  });

  it("leaves a token another page kept meanwhile for another server as it is", async () => {
    const { d, store, steps } = keptDeps();
    const someone = `dwp_${"b".repeat(12)}_${"s".repeat(43)}`;
    await store.set(kept(someone, "https://b.example.com"));
    expect(await forgetKept(d, team.origin, false)).toBe(true);
    expect([await store.get(), steps]).toEqual([kept(someone, "https://b.example.com"), []]);
  });
});

describe("an options page's reload while its join is in flight (round 6)", () => {
  it("waits for every join of the page's own to end, then reloads once; reloads at once with none", async () => {
    let reloads = 0;
    const r = heldReload(() => void reloads++);
    r.request();
    expect(reloads).toBe(1);
    let endFirst!: () => void;
    let endSecond!: () => void;
    const steps: string[] = [];
    // Called at once, inside `during`: nothing awaited before it, for the click's gesture.
    const first = r.during(() => (steps.push("first called"), new Promise<void>((done) => (endFirst = done))));
    const second = r.during(() => (steps.push("second called"), new Promise<void>((done) => (endSecond = done))));
    expect(steps).toEqual(["first called", "second called"]);
    r.request(); // another page's switch
    r.request();
    endFirst();
    await first;
    expect(reloads).toBe(1); // the second join is still on its way
    endSecond();
    await second;
    expect(reloads).toBe(2);
    // A join that fails, or throws as it's called, still lets the reload go.
    const failing = r.during(() => Promise.reject(new Error("no")));
    r.request();
    await expect(failing).rejects.toThrow("no");
    expect(reloads).toBe(3);
    const throwing = r.during<void>(() => {
      throw new Error("at once");
    });
    await expect(throwing).rejects.toThrow("at once");
    r.request();
    expect(reloads).toBe(4);
  });
});

describe("the proof (R30)", () => {
  it("is never asked of a team's server: it binds 127.0.0.1, and a certificate proves an https one", async () => {
    const sent: string[] = [];
    expect(await prove(team.origin, "t".repeat(43), extFetch(sent))).toBe("unrecognised");
    expect(await prove("http://localhost:4747", "t".repeat(43), extFetch(sent))).toBe("unrecognised"); // not the address it binds
    expect(sent).toEqual([]);
  });
});
