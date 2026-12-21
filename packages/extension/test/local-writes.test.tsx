import { type Capabilities, DocsworthClient } from "@docsworth/ui";
import { render } from "preact";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type ConnectView, Connector, MESSAGES } from "../src/connect.js";
import { Options, type OptionsEnv } from "../src/options/app.js";
import { loadSettings, localSave, onServerChange, PAIRED, PAIRING_PREFIX, saveSettings } from "../src/settings.js";
import { disconnectHeld, forgetKept, heldReload, type KeptDeps, replaceKept } from "../src/team.js";
import { memoryTokenStore } from "../src/token-store.js";
import { FakeArea } from "./fake-chrome.js";

// Team mode's adversarial review, round 7: the token store's local writers against a team join in
// another page. A person's token is revoked only where it's known, so a local write never replaces
// or forgets one: it keeps nothing when the store changed after its page acted, or held a team's
// token then (another page joined one, and this page is about to reload), and says so. Here the
// options page's Advanced paste and Disconnect, through the real localSave; pairing's approval is
// connect.test.ts's.

const LOCAL = "http://127.0.0.1:4747";
const OTHER_PORT = "http://127.0.0.1:4848";
const TEAM_ORIGIN = "https://docs.example.com";
const SERVE = "a".repeat(43); // the serve token kept when the page opens
const PASTED = "b".repeat(43);
const PERSON = `dwp_${"i".repeat(12)}_${"s".repeat(43)}`;
const CAPS: Capabilities = { mode: "local", login: null, org: "acme", repo: null, writes: true, write_tools: [], teams: [], pro: [] };

let container: HTMLElement | undefined;
afterEach(() => {
  if (!container) return;
  render(null, container);
  container.remove();
  container = undefined;
});

/** A gate a test opens: `wait()` resolves once `open()` is called. */
function gate() {
  let open!: () => void;
  const p = new Promise<void>((r) => (open = r));
  return { wait: () => p, open: () => open() };
}

/** chrome.storage and the token store as the extension's pages share them: a serve token kept for this computer's Docsworth. */
function extension() {
  const areas = { local: new FakeArea(), session: new FakeArea() };
  areas.local.data.set("server", LOCAL);
  const tokens = memoryTokenStore(SERVE);
  const kept: KeptDeps = {
    tokens,
    fetch: () => Promise.reject(new TypeError("no team server is kept, so none is told")),
    save: (server, token) => saveSettings(areas, tokens, server, token),
    exclusive: (fn) => fn(),
    giveBack: async () => undefined,
    unrevoked: async () => undefined,
  };
  /** Another options page joins a team's server: what its join keeps (replaceKept), once claimed. */
  const join = () => replaceKept(kept, TEAM_ORIGIN, PERSON);
  return { areas, tokens, join, kept };
}

/** A connector that never asks serve; its Cancel is the test's. */
const idleConnector = (cancel?: () => Promise<void>) => (onView: (v: ConnectView) => void) => {
  const c = new Connector({ server: "http://127.0.0.1:1", fetch: () => Promise.reject(new TypeError("no")), session: new FakeArea(), tokens: memoryTokenStore(), watch: () => () => {} }, onView);
  if (cancel) c.cancel = cancel;
  return c;
};

/** The options page for this computer's Docsworth, saving through the real localSave; `saved` is what each save answered. */
function options(x: ReturnType<typeof extension>, over: Partial<OptionsEnv> = {}) {
  const saved: boolean[] = [];
  container = document.createElement("div");
  document.body.appendChild(container);
  const env: OptionsEnv = {
    extensionId: "abcdefghijklmnopabcdefghijklmnop",
    server: LOCAL,
    check: async () => "ok",
    saving: async () => {
      const save = await localSave(x.areas, x.tokens);
      return async (server, token) => {
        const r = await save(server, token);
        saved.push(r);
        return r;
      };
    },
    connector: idleConnector(),
    ...over,
  };
  render(<Options env={env} />, container);
  return { root: container, saved };
}

const button = (root: HTMLElement, text: string) => [...root.querySelectorAll("button")].find((b) => b.textContent === text)!;
const paste = async (root: HTMLElement, value: string) => {
  const field = [...root.querySelectorAll("label")].find((l) => l.textContent?.startsWith("Link or token"))!.querySelector("input")!;
  field.value = value;
  field.dispatchEvent(new Event("input", { bubbles: true }));
  await vi.waitFor(() => expect(root.querySelector<HTMLButtonElement>(".dw-advanced button[type=submit]")!.disabled).toBe(false));
  root.querySelector(".dw-advanced form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
};
/** A connection test that answers once the test lets it: the window between the page's read and its save. */
const heldTest = (answer: Promise<void>, asked: () => void) => (url: string, token: () => Promise<string>) => {
  const c = new DocsworthClient({ url, token });
  c.call = (async () => (asked(), await answer, CAPS)) as DocsworthClient["call"];
  c.close = async () => undefined;
  return c;
};

describe("the options page's own saves, against a team join in another page", () => {
  it("Disconnect forgets nothing when another page joins a team's server while serve's dialog is closed", async () => {
    const x = extension();
    const closing = gate();
    let cancelling = false;
    const { root, saved } = options(x, { connector: idleConnector(async () => ((cancelling = true), await closing.wait())) });
    await vi.waitFor(() => expect(root.textContent).toContain("Connected."));
    button(root, "Disconnect").click();
    await vi.waitFor(() => expect(cancelling).toBe(true)); // read the store; closing serve's dialog
    await x.join();
    closing.open();
    await vi.waitFor(() => expect(saved).toHaveLength(1));
    expect(await loadSettings(x.areas, x.tokens)).toEqual({ server: TEAM_ORIGIN, token: PERSON, repo: null });
    expect(saved).toEqual([false]);
    expect(root.textContent).toContain(MESSAGES.changed);
  });

  it("a pasted link keeps nothing when another page joins a team's server while the link is tested", async () => {
    const x = extension();
    const testing = gate();
    let asked = false;
    const { root, saved } = options(x, { check: async () => "none", client: heldTest(testing.wait(), () => (asked = true)) });
    await paste(root, `${OTHER_PORT}/#t=${PASTED}`);
    await vi.waitFor(() => expect(asked).toBe(true)); // read the store; testing the link
    await x.join();
    testing.open();
    await vi.waitFor(() => expect(saved).toHaveLength(1));
    expect(await loadSettings(x.areas, x.tokens)).toEqual({ server: TEAM_ORIGIN, token: PERSON, repo: null });
    expect(saved).toEqual([false]);
    expect(root.textContent).toContain(MESSAGES.changed);
    expect(root.textContent).not.toContain("Connected to");
  });

  // The join landed just before the click: the store holds a team's token, and the address that
  // reloads this page is on its way. Nothing moves the generation after the read, so only the
  // token read says this page mustn't write.
  it("Disconnect in a page about to reload for a team's server forgets nothing", async () => {
    const x = extension();
    const { root, saved } = options(x);
    await vi.waitFor(() => expect(root.textContent).toContain("Connected."));
    await x.join();
    button(root, "Disconnect").click();
    await vi.waitFor(() => expect(saved).toHaveLength(1));
    expect(await loadSettings(x.areas, x.tokens)).toEqual({ server: TEAM_ORIGIN, token: PERSON, repo: null });
    expect(saved).toEqual([false]);
    expect(root.textContent).toContain(MESSAGES.changed);
  });

  it("a pasted link in a page about to reload for a team's server keeps nothing", async () => {
    const x = extension();
    const { root, saved } = options(x, { check: async () => "none", client: heldTest(Promise.resolve(), () => undefined) });
    await x.join();
    await paste(root, `${OTHER_PORT}/#t=${PASTED}`);
    await vi.waitFor(() => expect(saved).toHaveLength(1));
    expect(await loadSettings(x.areas, x.tokens)).toEqual({ server: TEAM_ORIGIN, token: PERSON, repo: null });
    expect(saved).toEqual([false]);
    expect(root.textContent).toContain(MESSAGES.changed);
  });

  it("without another page, Disconnect forgets and a pasted link keeps, as before", async () => {
    const x = extension();
    const { root, saved } = options(x, { client: heldTest(Promise.resolve(), () => undefined) });
    await vi.waitFor(() => expect(root.textContent).toContain("Connected."));
    button(root, "Disconnect").click();
    await vi.waitFor(() => expect(saved).toEqual([true]));
    expect(await loadSettings(x.areas, x.tokens)).toEqual({ server: LOCAL, token: null, repo: null });
    await paste(root, `${OTHER_PORT}/#t=${PASTED}`);
    await vi.waitFor(() => expect(saved).toEqual([true, true]));
    expect(await loadSettings(x.areas, x.tokens)).toEqual({ server: OTHER_PORT, token: PASTED, repo: null });
    expect(root.textContent).not.toContain(MESSAGES.changed);
  });
});

describe("what a local Disconnect forgets beside the token", () => {
  it("is what was there before it forgot the token: a Connect started just after keeps its pairing request", async () => {
    const x = extension();
    const record = (id: string) => ({ server: LOCAL, request: id.repeat(22), expires: Date.now() + 120_000 });
    await x.areas.session.set({ [`${PAIRING_PREFIX}${"A".repeat(22)}`]: record("A") }); // in flight as Disconnect is clicked
    const save = await localSave(x.areas, x.tokens);
    // Another page's Connect, just after the token is forgotten: its own request, read on the new generation.
    const clearIf = x.tokens.clearIf;
    x.tokens.clearIf = async (g) => {
      const r = await clearIf(g);
      await x.areas.session.set({ [`${PAIRING_PREFIX}${"B".repeat(22)}`]: record("B") });
      return r;
    };
    expect(await save(LOCAL, null)).toBe(true);
    expect(x.tokens.value).toBeNull();
    expect([...x.areas.session.data.keys()].filter((k) => k.startsWith(PAIRING_PREFIX))).toEqual([`${PAIRING_PREFIX}${"B".repeat(22)}`]);
  });
});

describe("the address a local save writes", () => {
  const THIRD_PORT = "http://127.0.0.1:4949";
  const THIRD = "c".repeat(43);
  // Another page saves after this save's token: a join, or a pasted link read on the new generation.
  const after = {
    "a team join": async (x: ReturnType<typeof extension>) => (await x.join(), { server: TEAM_ORIGIN, token: PERSON }),
    "another page's pasted link": async (x: ReturnType<typeof extension>) => {
      expect(await (await localSave(x.areas, x.tokens))(THIRD_PORT, THIRD)).toBe(true);
      return { server: THIRD_PORT, token: THIRD };
    },
  };

  for (const [which, other] of Object.entries(after))
    it(`goes with its token: ${which} just after a local save keeps its own address`, async () => {
      const x = extension();
      const save = await localSave(x.areas, x.tokens);
      // The save's token is committed, and its marker written but not yet answered: the other
      // save then runs whole (token, marker, address) before this one goes on to its address.
      const marked = gate();
      const set = x.areas.session.set.bind(x.areas.session);
      let held = false;
      x.areas.session.set = async (items) => {
        await set(items);
        if (PAIRED in items && !held) await ((held = true), marked.wait());
      };
      const saving = save(OTHER_PORT, PASTED);
      await vi.waitFor(() => expect(held).toBe(true));
      expect(x.tokens.value).toBe(PASTED);
      const kept = await other(x);
      marked.open();
      expect(await saving).toBe(true); // it was saved; the save after it is what's kept
      expect(x.areas.local.data.get("server")).toBe(kept.server);
      expect(await loadSettings(x.areas, x.tokens)).toEqual({ ...kept, repo: null });
    });

  // The address write itself can't be in the token's transaction: a join landing whole after a
  // local save's check of the generation and before its address write leaves this computer's
  // address beside the team's token. The team's token names its own server, so that's the server.
  for (const token of [PASTED, null])
    it(`can't take a team's server away: a join between a local ${token ? "paste" : "Disconnect"}'s check and its address write`, async () => {
      const x = extension();
      const save = await localSave(x.areas, x.tokens);
      const snapshot = x.tokens.snapshot;
      let checks = 0;
      x.tokens.snapshot = async () => {
        const r = await snapshot(); // the check reads the save's own generation...
        if (++checks === 1) await x.join(); // ...and the join completes before it answers
        return r;
      };
      expect(await save(token ? OTHER_PORT : LOCAL, token)).toBe(true);
      expect(checks).toBe(1);
      expect(await loadSettings(x.areas, x.tokens)).toEqual({ server: TEAM_ORIGIN, token: PERSON, repo: null });
    });
});

// A kept team token names the server, so the server an options page was opened for can change with
// the token alone: the page starts over when the server as loadSettings reads it changes, not only
// when the address does. Chrome reports only values that changed, so a write of the address already
// stored reports nothing.
describe("an options page starting over", () => {
  const marker = { [PAIRED]: { newValue: 1 } };
  const opened = async (x: ReturnType<typeof extension>) => {
    const { server } = await loadSettings(x.areas, x.tokens);
    const restarts: string[] = [];
    return { server, restarts, changed: onServerChange(x.areas, x.tokens, server, () => restarts.push("restart")) };
  };

  it("does after a team's Disconnect, though the address it writes was already there", async () => {
    const x = extension();
    // What the race the adversarial review found leaves: a join's token, and this computer's address.
    await x.join();
    x.areas.local.data.set("server", LOCAL);
    const page = await opened(x);
    expect(page.server).toBe(TEAM_ORIGIN);
    expect(await forgetKept(x.kept, TEAM_ORIGIN, true)).toBe(true); // its server didn't answer: forgotten anyway
    expect(await loadSettings(x.areas, x.tokens)).toEqual({ server: LOCAL, token: null, repo: null });
    await page.changed(marker, "session"); // the address written was the one stored: only the marker changed
    expect(page.restarts).toEqual(["restart"]);
  });

  it("doesn't when a local save's address lands after a join: the team's token still names its server", async () => {
    const x = extension();
    await x.join();
    const page = await opened(x);
    expect(page.server).toBe(TEAM_ORIGIN);
    x.areas.local.data.set("server", LOCAL); // the local save's address, written last
    await page.changed({ server: { newValue: LOCAL } }, "local");
    expect(page.restarts).toEqual([]);
  });

  // The marker moves the server the page reads as soon as the token is forgotten, before the
  // address and the host permission are put back: a reload then would cut them off. The page's
  // reload is held until the team's Disconnect ends, as it is for a join.
  it("waits for a team's Disconnect to end, after a link for another port was saved over the join's address", async () => {
    const x = extension();
    await x.join();
    x.areas.local.data.set("server", OTHER_PORT); // the race's late local address, another port's
    const page = await opened(x);
    expect(page.server).toBe(TEAM_ORIGIN);
    let gaveBack = false;
    const reloads: { address: unknown; gaveBack: boolean }[] = [];
    const reload = heldReload(() => reloads.push({ address: x.areas.local.data.get("server"), gaveBack }));
    const changed = onServerChange(x.areas, x.tokens, page.server, () => reload.request());
    // chrome.storage.onChanged, heard as each write lands.
    for (const [area, name] of [[x.areas.session, "session"], [x.areas.local, "local"]] as const) {
      const set = area.set.bind(area);
      area.set = async (items) => (await set(items), await changed(items, name));
    }
    const disconnect = disconnectHeld({ ...x.kept, giveBack: async () => void (gaveBack = true) }, TEAM_ORIGIN, reload);
    expect(await disconnect(true)).toBe(true);
    expect(reloads).toEqual([{ address: LOCAL, gaveBack: true }]);
  });

  // Each write that moves the server (the token's marker, then the address) reports it: the page
  // asks to start over once. A second location.reload() while the first is on its way restarts
  // the navigation, and Chrome then reports the old page again (in CI, its console a second time).
  it("asks once for one change of server, though the marker and the address both report it", async () => {
    const x = extension();
    const page = await opened(x);
    await x.join(); // another page's join: its token's marker, then its address
    await page.changed(marker, "session");
    await page.changed({ server: { newValue: TEAM_ORIGIN } }, "local");
    expect(page.restarts).toEqual(["restart"]);
  });

  it("reloads once after a join of its own, its writes reported after the join ends, as Chrome may", async () => {
    const x = extension();
    const page = await opened(x);
    let reloads = 0;
    const reload = heldReload(() => void reloads++);
    const changed = onServerChange(x.areas, x.tokens, page.server, () => reload.request());
    // chrome.storage.onChanged, heard a task after each write lands.
    const heard: Promise<void>[] = [];
    for (const [area, name] of [[x.areas.session, "session"], [x.areas.local, "local"]] as const) {
      const set = area.set.bind(area);
      area.set = async (items) => {
        await set(items);
        heard.push(new Promise<void>((done) => setTimeout(() => void changed(items, name).then(done), 0)));
      };
    }
    await reload.during(() => x.join()); // the join's own claim and keep, held as main.tsx holds it
    while (heard.length) await heard.shift();
    expect(reloads).toBe(1);
  });

  it("doesn't after a local Disconnect, which keeps the same server", async () => {
    const x = extension();
    const page = await opened(x);
    expect(await (await localSave(x.areas, x.tokens))(LOCAL, null)).toBe(true);
    await page.changed(marker, "session");
    expect(page.restarts).toEqual([]);
  });

  it("does when another page joins a team's server, or saves a link for another port", async () => {
    for (const other of [
      async (x: ReturnType<typeof extension>) => void (await x.join()),
      async (x: ReturnType<typeof extension>) => void (await (await localSave(x.areas, x.tokens))(OTHER_PORT, PASTED)),
    ]) {
      const x = extension();
      const page = await opened(x);
      await other(x);
      await page.changed(marker, "session");
      await page.changed({ server: { newValue: x.areas.local.data.get("server") } }, "local");
      expect(page.restarts.length).toBeGreaterThan(0);
    }
  });
});
