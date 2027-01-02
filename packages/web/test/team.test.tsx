import { type ChildProcess, fork } from "node:child_process";
import { request } from "node:https";
import { join } from "node:path";
import { forgetPersonal, type Mine, opened, type PersonalPlace, setAppBase, star, usePersonal } from "@docsworth/ui";
import { render } from "preact";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { NoToken } from "../src/app.js";
import { browserLabel, type Claimed, claimInvite, displace, displaced, readMode, revokeToken, takeInvite } from "../src/auth.js";
import { booter, memoryStorage } from "../src/boot.js";
import { leave } from "./leave.js";

// The web app in team mode (R7, R29): an invite's code leaves the address bar first and is claimed
// only on Connect; a pasted invite connects; Settings says who the browser is connected as and
// makes a link for another; Disconnect revokes the token on the server before forgetting it,
// wherever it's clicked. Against the real team server (team-server.ts, in its own process).

const setURL = (url: string) => (window as unknown as { happyDOM: { setURL(u: string): void } }).happyDOM.setURL(url);

const CODE = "AbCdEfGhIjKlMnOp01-_xy";
const PERSONAL = `dwp_${"i".repeat(12)}_${"s".repeat(43)}`;
const OTHER_PERSONAL = `dwp_${"j".repeat(12)}_${"t".repeat(43)}`;
const SERVE = "k".repeat(43);

let container: HTMLElement;
afterEach(() => {
  vi.unstubAllGlobals();
  leave(container);
  sessionStorage.clear();
  localStorage.clear();
  setAppBase("");
});

function mounted(): HTMLElement {
  container = document.createElement("div");
  document.body.appendChild(container);
  return container;
}

const button = (root: HTMLElement, text: string) => {
  const b = [...root.querySelectorAll("button")].find((x) => x.textContent === text);
  if (!b) throw new Error(`no button "${text}" in: ${root.textContent}`);
  return b;
};

function type(input: HTMLInputElement, value: string) {
  input.value = value;
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

describe("the booter with an invite in the address bar (R7)", () => {
  // The app these tabs mount once connected reaches no server: there's none at docs.example.com.
  beforeEach(() => vi.stubGlobal("fetch", async () => Promise.reject(new TypeError("Failed to fetch"))));
  /** A tab at `hash`, whose claims and revokes are recorded; the browser may keep a token. */
  function tab(hash: string, opts: { browserHolds?: string; claim?: Claimed; revoked?: boolean } = {}) {
    const root = mounted();
    const browser = memoryStorage();
    const storage = memoryStorage();
    if (opts.browserHolds) browser.setItem("docsworth-token", opts.browserHolds);
    const steps: string[] = [];
    const t = booter({
      tab: storage,
      browser,
      location: { hash, origin: "https://docs.example.com", pathname: "/", search: "" },
      history: { replaceState: (_s: unknown, _t: string, url: string) => void steps.push(`strip ${url}`) },
      show: (view) => render(view, root),
      claimInvite: async (code) => (steps.push(`claim ${code}`), opts.claim ?? { ok: true, token: PERSONAL, login: "alice" }),
      revoke: async (token) => (steps.push(`revoke ${token}`), opts.revoked ?? true),
      mode: async () => (steps.push("mode"), "team"),
    });
    return { t, root, steps, browser, storage };
  }

  it("takes the code out of the address bar before anything else, and claims it only on Connect", async () => {
    const { t, root, steps, browser } = tab(`#i=${CODE}`);
    await t.start();
    await new Promise((r) => setTimeout(r, 50));
    // Rendered, and nothing asked of the server: only the address bar was touched.
    expect(steps).toEqual(["strip https://docs.example.com/"]);
    expect(root.textContent).toContain("Connect this browser to docs.example.com.");
    expect(browser.getItem("docsworth-token")).toBeNull();
    button(root, "Connect").click();
    await vi.waitFor(() => expect(steps).toEqual(["strip https://docs.example.com/", `claim ${CODE}`]));
    await vi.waitFor(() => expect(browser.getItem("docsworth-token")).toBe(PERSONAL));
  });

  it("says why an invite didn't connect, and keeps the screen", async () => {
    const { t, root, browser } = tab(`#i=${CODE}`, { claim: { ok: false, why: "used" } });
    await t.start();
    button(root, "Connect").click();
    await vi.waitFor(() => expect(root.textContent).toContain("This invite was already used, or has expired: an invite works once. Ask this server's admin for a new one."));
    expect(browser.getItem("docsworth-token")).toBeNull();
  });

  it("isn't replaced by another tab connecting, so the invite isn't lost; and can keep the browser's connection instead", async () => {
    const { t, root, browser, steps, storage } = tab(`#i=${CODE}`, { browserHolds: OTHER_PERSONAL });
    await t.start();
    browser.setItem("docsworth-token", PERSONAL);
    t.follow();
    expect(root.textContent).toContain("Connect this browser to docs.example.com.");
    button(root, "Keep this browser's connection").click();
    await new Promise((r) => setTimeout(r, 0));
    expect(root.textContent).not.toContain("Connect this browser to docs.example.com.");
    expect(steps.filter((s) => s.startsWith("claim"))).toEqual([]);
    // The connection the browser holds at the click, not the one it held when the screen opened.
    expect(storage.getItem("docsworth-token")).toBe(PERSONAL);
  });

  it("keeps the invite screen, with no Keep, when the browser's connection went while it showed", async () => {
    const { t, root, browser, storage } = tab(`#i=${CODE}`, { browserHolds: OTHER_PERSONAL });
    await t.start();
    browser.removeItem("docsworth-token"); // another tab's Disconnect
    t.follow();
    button(root, "Keep this browser's connection").click();
    await new Promise((r) => setTimeout(r, 0));
    expect(root.textContent).toContain("Connect this browser to docs.example.com.");
    expect(root.textContent).not.toContain("Keep this browser's connection");
    expect(storage.getItem("docsworth-token")).toBeNull();
  });
});

describe("Disconnect through the booter (R29)", () => {
  /** The booter's Disconnect callback for a tab started with `token`, and what it did. */
  async function disconnecting(token: string, revoked = true) {
    const browser = memoryStorage();
    const storage = memoryStorage();
    browser.setItem("docsworth-token", token);
    const steps: string[] = [];
    const shown: { props: { client: unknown; reason?: string; unrevoked?: boolean; onDisconnect?: () => unknown } }[] = [];
    const t = booter({
      tab: storage,
      browser,
      location: { hash: "", origin: "https://docs.example.com", pathname: "/", search: "" },
      history: { replaceState: () => {} },
      show: (v) => void shown.push(v as never),
      revoke: async (tok) => (steps.push(`revoke ${tok}`), revoked),
      mode: async () => "team",
    });
    await t.start();
    storage.setItem("docsworth-session", "s1");
    return { t, browser, storage, steps, shown, last: () => shown.at(-1)! };
  }

  it("revokes a person's token, then forgets it in the browser and the tab", async () => {
    const { last, steps, browser, storage } = await disconnecting(PERSONAL);
    const before = last();
    await before.props.onDisconnect!();
    expect(steps).toEqual([`revoke ${PERSONAL}`]);
    expect(browser.getItem("docsworth-token")).toBeNull();
    expect(storage.getItem("docsworth-token")).toBeNull();
    expect(storage.getItem("docsworth-session")).toBeNull();
    expect(last().props.client).toBeNull();
    expect(last().props.reason).toBeUndefined();
  });

  it("revokes the token another tab connected with since, too: no token this browser held still works", async () => {
    const { last, steps, browser } = await disconnecting(PERSONAL);
    browser.setItem("docsworth-token", OTHER_PERSONAL);
    await last().props.onDisconnect!();
    expect(steps.sort()).toEqual([`revoke ${PERSONAL}`, `revoke ${OTHER_PERSONAL}`]);
    expect(browser.getItem("docsworth-token")).toBeNull();
  });

  it("forgets every repository's and person's kept pages, a person's or a local server's, whether or not the server could be told", async () => {
    for (const [token, revoked] of [[PERSONAL, true], [PERSONAL, false], [SERVE, true]] as const) {
      const { last, browser } = await disconnecting(token, revoked);
      for (const k of ["one:101", "two:101", "one:202", "one:", "~43:abc:"]) browser.setItem(`docsworth.personal:${k}`, '{"v":1,"starred":["rb-a"]}');
      browser.setItem("docsworth-theme", "dark");
      await last().props.onDisconnect!();
      expect(Array.from({ length: browser.length }, (_, i) => browser.key(i)).filter((k) => k !== "docsworth-displaced" && k !== "docsworth-disconnected"), `${token} ${revoked}`).toEqual(["docsworth-theme"]);
    }
  });

  it("forgets a page opened while the revoke was on its way", async () => {
    const browser = memoryStorage();
    browser.setItem("docsworth-token", PERSONAL);
    const shown: { props: { onDisconnect?: () => unknown } }[] = [];
    const t = booter({ tab: memoryStorage(), browser, location: { hash: "", origin: "https://docs.example.com", pathname: "/", search: "" }, history: { replaceState: () => {} }, show: (v) => void shown.push(v as never), revoke: async () => (browser.setItem("docsworth.personal:one:101", "{}"), true) });
    await t.start();
    await shown.at(-1)!.props.onDisconnect!();
    expect([browser.length, browser.key(0)]).toEqual([1, "docsworth-disconnected"]); // only that someone disconnected it
  });

  it("lets a tab write no kept page once the browser is disconnected, before it hears of it; after a reconnect, only what it shows", async () => {
    const { last, browser } = await disconnecting(SERVE);
    const { personal } = last().props as unknown as { personal: PersonalPlace };
    let mine: Mine | null = null;
    const Lists = () => ((mine = usePersonal(personal, "")), null);
    const draw = () => render(<Lists />, mounted());
    draw();
    mine!.change(star("rb-starred", true));
    const [key] = Array.from({ length: browser.length }, (_, i) => browser.key(i)!).filter((k) => k.startsWith("docsworth.personal:"));
    expect(JSON.parse(browser.getItem(key!)!)).toMatchObject({ starred: ["rb-starred"] });
    await vi.waitFor(() => expect(mine!.starred).toEqual(["rb-starred"]), { timeout: 8000 }); // drawn with it
    // Another tab's Disconnect: this one still holds the lists it drew, and is about to add a page.
    browser.removeItem("docsworth-token");
    forgetPersonal(browser);
    mine!.change(opened("rb-late"));
    expect(browser.getItem(key!)).toBeNull();
    // Connected again before this tab heard: what was cleared stays cleared.
    browser.setItem("docsworth-token", SERVE);
    mine!.change(opened("rb-late"));
    expect(JSON.parse(browser.getItem(key!)!)).toEqual({ v: 1, recent: ["rb-late"], starred: [], watched: [], seen: [] });
  });

  it("still forgets the token when the server couldn't be told, and says so", async () => {
    const { last, browser } = await disconnecting(PERSONAL, false);
    await last().props.onDisconnect!();
    expect(browser.getItem("docsworth-token")).toBeNull();
    expect(last().props.client).toBeNull();
    expect(last().props.unrevoked).toBe(true);
  });

  it("keeps a token another tab connected with while the revoke was on its way", async () => {
    const THIRD = `dwp_${"k".repeat(12)}_${"u".repeat(43)}`;
    const browser = memoryStorage();
    browser.setItem("docsworth-token", PERSONAL);
    const shown: { props: { onDisconnect?: () => unknown } }[] = [];
    const t = booter({
      tab: memoryStorage(),
      browser,
      location: { hash: "", origin: "https://docs.example.com", pathname: "/", search: "" },
      history: { replaceState: () => {} },
      show: (v) => void shown.push(v as never),
      revoke: async () => (browser.setItem("docsworth-token", THIRD), true),
    });
    await t.start();
    await shown.at(-1)!.props.onDisconnect!();
    expect(browser.getItem("docsworth-token")).toBe(THIRD);
  });

  it("leaves a screen that replaced this one while the revoke was on its way as it is", async () => {
    const browser = memoryStorage();
    const storage = memoryStorage();
    browser.setItem("docsworth-token", PERSONAL);
    const shown: { key: unknown; props: { client: unknown; unrevoked?: boolean; onDisconnect?: () => unknown } }[] = [];
    let t!: ReturnType<typeof booter>;
    t = booter({
      tab: storage,
      browser,
      location: { hash: "", origin: "https://docs.example.com", pathname: "/", search: "" },
      history: { replaceState: () => {} },
      show: (v) => void shown.push(v as never),
      // Meanwhile another tab disconnects, and this one follows it to the connect screen.
      revoke: async () => (browser.removeItem("docsworth-token"), t.follow(), false),
    });
    await t.start();
    storage.setItem("docsworth-session", "s1");
    await shown.at(-1)!.props.onDisconnect!();
    // The same screen, by its key, now saying the token it was about is still to revoke.
    expect(shown.map((v) => v.key)).toEqual([1, 2, 2]);
    expect(shown.map((v) => v.props.unrevoked)).toEqual([false, false, true]);
    expect(storage.getItem("docsworth-session")).toBe("s1"); // followed, as connect-once follows: sessions kept
  });

  it("forgets the tab on Disconnect even when a call in flight comes back refused meanwhile", async () => {
    // The revoke lands first, so a call this tab still had out is refused: that 401 isn't the
    // screen for a refused token, since the person asked to disconnect, and the tab is forgotten.
    vi.stubGlobal("fetch", async () => new Response(JSON.stringify({ error: { code: "unauthorized", message: "a valid bearer token is required" } }), { status: 401, headers: { "content-type": "application/json" } }));
    const browser = memoryStorage();
    const storage = memoryStorage();
    browser.setItem("docsworth-token", PERSONAL);
    const shown: { props: { client: { call(n: string): Promise<unknown> } | null; reason?: string; onDisconnect?: () => unknown } }[] = [];
    const t = booter({
      tab: storage,
      browser,
      location: { hash: "", origin: "https://docs.example.com", pathname: "/", search: "" },
      history: { replaceState: () => {} },
      show: (v) => void shown.push(v as never),
      revoke: async () => (await shown.at(-1)!.props.client!.call("ui_pages").catch(() => undefined), true),
      mode: async () => "team",
    });
    await t.start();
    storage.setItem("docsworth-session", "s1");
    storage.setItem("docsworth-draft:edit:rb-x", "{}");
    expect(storage.getItem("docsworth-token")).toBe(PERSONAL); // the tab's marker
    await shown.at(-1)!.props.onDisconnect!();
    // The marker, the session and the drafts all go, as in a Disconnect with nothing out.
    expect(storage.getItem("docsworth-token")).toBeNull();
    expect(storage.getItem("docsworth-session")).toBeNull();
    expect(storage.getItem("docsworth-draft:edit:rb-x")).toBeNull();
    expect(browser.getItem("docsworth-token")).toBeNull();
    expect(shown.at(-1)!.props.client).toBeNull();
    expect(shown.at(-1)!.props.reason).toBeUndefined();
  });

  it("forgets the tab on Disconnect clicked in Settings before its first call answered, when that call comes back refused (round 2's finding)", async () => {
    // Settings offers Disconnect while ui_capabilities is still out; the revoke refuses that call,
    // whose error the app itself reads as a refused token. The Disconnect still forgets the tab.
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    vi.stubGlobal("fetch", async () => {
      await held;
      return new Response(JSON.stringify({ error: { code: "unauthorized", message: "a valid bearer token is required" } }), { status: 401, headers: { "content-type": "application/json" } });
    });
    setURL("https://docs.example.com/settings"); // the app routes by the window's address
    const root = mounted();
    const browser = memoryStorage();
    const storage = memoryStorage();
    browser.setItem("docsworth-token", PERSONAL);
    const t = booter({
      tab: storage,
      browser,
      location: { hash: "", origin: "https://docs.example.com", pathname: "/settings", search: "" },
      history: { replaceState: () => {} },
      show: (v) => render(v, root),
      revoke: async () => {
        release();
        await new Promise((r) => setTimeout(r, 200)); // the refused answer reaches the app first
        return true;
      },
      mode: async () => "team",
    });
    await t.start();
    storage.setItem("docsworth-session", "s1");
    storage.setItem("docsworth-draft:edit:rb-x", "{}");
    await vi.waitFor(() => button(root, "Disconnect this browser"));
    button(root, "Disconnect this browser").click();
    await vi.waitFor(() => expect(storage.getItem("docsworth-token")).toBeNull());
    expect(storage.getItem("docsworth-session")).toBeNull();
    expect(storage.getItem("docsworth-draft:edit:rb-x")).toBeNull();
    expect(browser.getItem("docsworth-token")).toBeNull();
    expect(root.textContent).not.toContain("This browser's token no longer works.");
    setURL("https://docs.example.com/");
  });

  it("keeps a token an invite replaced, and Disconnect revokes it with the rest, after a reload too (round 4's finding)", async () => {
    const root = mounted();
    const browser = memoryStorage();
    browser.setItem("docsworth-token", PERSONAL);
    const steps: string[] = [];
    const boot = (hash: string) =>
      booter({
        tab: memoryStorage(),
        browser,
        location: { hash, origin: "https://docs.example.com", pathname: "/", search: "" },
        history: { replaceState: () => {} },
        show: (v) => render(v, root),
        claimInvite: async () => ({ ok: true, token: OTHER_PERSONAL, login: "alice" }),
        revoke: async (t) => (steps.push(`revoke ${t}`), true),
      });
    vi.stubGlobal("fetch", async () => Promise.reject(new TypeError("Failed to fetch")));
    // Connected already; another invite is opened, and Connect claims it.
    await boot(`#i=${CODE}`).start();
    button(root, "Connect").click();
    await vi.waitFor(() => expect(browser.getItem("docsworth-token")).toBe(OTHER_PERSONAL));
    expect(JSON.parse(browser.getItem("docsworth-displaced")!)).toEqual([PERSONAL]);
    // A reload: the tab knows only the new token. Its Disconnect revokes both.
    const shown: { props: { onDisconnect?: () => unknown } }[] = [];
    const t = booter({ tab: memoryStorage(), browser, location: { hash: "", origin: "https://docs.example.com", pathname: "/", search: "" }, history: { replaceState: () => {} }, show: (v) => void shown.push(v as never), revoke: async (tok) => (steps.push(`revoke ${tok}`), true) });
    await t.start();
    await shown.at(-1)!.props.onDisconnect!();
    expect(steps.sort()).toEqual([`revoke ${PERSONAL}`, `revoke ${OTHER_PERSONAL}`]);
    expect([browser.getItem("docsworth-token"), browser.getItem("docsworth-displaced")]).toEqual([null, null]);
  });

  it("replaces the token, and sweeps on Disconnect, inside the browser-wide lock: no other tab between the read and the write (round 5)", async () => {
    let locked = false;
    const outside: string[] = [];
    const browser = memoryStorage();
    browser.setItem("docsworth-token", PERSONAL);
    // The browser's storage, noting any write of the token or its list made outside the lock.
    const watched: Storage = Object.assign(Object.create(browser), {
      setItem: (k: string, v: string) => (locked || !k.startsWith("docsworth-") || outside.push(`set ${k}`), browser.setItem(k, v)),
      removeItem: (k: string) => (locked || !k.startsWith("docsworth-") || outside.push(`remove ${k}`), browser.removeItem(k)),
      getItem: (k: string) => browser.getItem(k),
    });
    const exclusive = async <T,>(fn: () => Promise<T>) => {
      locked = true;
      try {
        return await fn();
      } finally {
        locked = false;
      }
    };
    const root = mounted();
    vi.stubGlobal("fetch", async () => Promise.reject(new TypeError("Failed to fetch")));
    const shown: { props: { onDisconnect?: () => unknown } }[] = [];
    const t = booter({
      tab: memoryStorage(),
      browser: watched,
      location: { hash: `#i=${CODE}`, origin: "https://docs.example.com", pathname: "/", search: "" },
      history: { replaceState: () => {} },
      show: (v) => (shown.push(v as never), render(v, root)),
      claimInvite: async () => ({ ok: true, token: OTHER_PERSONAL, login: "alice" }),
      revoke: async () => true,
      exclusive,
    });
    await t.start();
    button(root, "Connect").click();
    await vi.waitFor(() => expect(browser.getItem("docsworth-token")).toBe(OTHER_PERSONAL));
    expect(JSON.parse(browser.getItem("docsworth-displaced")!)).toEqual([PERSONAL]);
    await (shown.at(-1)!.props.onDisconnect!() as Promise<void>);
    expect([browser.getItem("docsworth-token"), browser.getItem("docsworth-displaced")]).toEqual([null, null]);
    expect(outside).toEqual([]);
  });

  it("keeps a token the server couldn't be told about listed, and the next Disconnect tries it again", async () => {
    const browser = memoryStorage();
    browser.setItem("docsworth-token", PERSONAL);
    let up = false;
    const steps: string[] = [];
    const tab = () => {
      const shown: { props: { onDisconnect?: () => unknown; unrevoked?: boolean } }[] = [];
      const t = booter({ tab: memoryStorage(), browser, location: { hash: "", origin: "https://docs.example.com", pathname: "/", search: "" }, history: { replaceState: () => {} }, show: (v) => void shown.push(v as never), revoke: async (tok) => (steps.push(`revoke ${tok}`), up) });
      return { t, shown };
    };
    const first = tab();
    await first.t.start();
    await first.shown.at(-1)!.props.onDisconnect!();
    expect(first.shown.at(-1)!.props.unrevoked).toBe(true);
    expect(JSON.parse(browser.getItem("docsworth-displaced")!)).toEqual([PERSONAL]);
    // Connected again later (another invite), and the server answers now.
    up = true;
    browser.setItem("docsworth-token", OTHER_PERSONAL);
    const second = tab();
    await second.t.start();
    await second.shown.at(-1)!.props.onDisconnect!();
    expect(steps.sort()).toEqual([`revoke ${PERSONAL}`, `revoke ${PERSONAL}`, `revoke ${OTHER_PERSONAL}`]);
    expect(browser.getItem("docsworth-displaced")).toBeNull();
    expect(second.shown.at(-1)!.props.unrevoked).toBe(false);
  });

  it("never sends a local server's token to be revoked", async () => {
    const { last, steps, browser } = await disconnecting(SERVE);
    await last().props.onDisconnect!();
    expect(steps).toEqual([]);
    expect(browser.getItem("docsworth-token")).toBeNull();
  });
});

describe("the team connect screen (R29)", () => {
  it("has no pairing: it takes an invite for this server, and points one for another server at it", async () => {
    const root = mounted();
    const claimed: string[] = [];
    render(<NoToken team here={{ origin: "https://docs.example.com" }} onInvite={async (code) => (claimed.push(code), { ok: false, why: "used" })} />, root);
    expect(root.textContent).toContain("This server connects people by invite.");
    expect(root.textContent).not.toContain("Allow");
    const paste = async (text: string) => {
      type(root.querySelector<HTMLInputElement>("input")!, text);
      await new Promise((r) => setTimeout(r, 0));
      button(root, "Connect").click();
      await new Promise((r) => setTimeout(r, 0));
    };
    await paste(`https://other.example.com/#i=${CODE}`);
    expect(root.textContent).toContain("That invite is for https://other.example.com, not this server. Open the link itself in this browser.");
    await paste(`http://docs.example.com/#i=${CODE}`);
    expect(root.textContent).toContain("That isn't an invite link");
    expect(claimed).toEqual([]);
    await paste(`https://docs.example.com/#i=${CODE}`);
    await vi.waitFor(() => expect(root.textContent).toContain("This invite was already used, or has expired"));
    expect(claimed).toEqual([CODE]);
    // The field is cleared once read, so nothing keeps the link.
    expect(root.querySelector<HTMLInputElement>("input")!.value).toBe("");
  });

  it("asks the server's mode when it isn't known, and shows a local server's Connect for local", async () => {
    const root = mounted();
    let answer!: (m: "team" | "local") => void;
    render(<NoToken mode={() => new Promise((r) => (answer = r))} />, root);
    expect(root.textContent).toContain("Connecting…");
    await vi.waitFor(() => expect(answer).toBeTypeOf("function")); // asked once the screen is on the page
    answer("local");
    await vi.waitFor(() => expect(root.textContent).toContain("Connect this browser to Docsworth."));
    expect(root.textContent).toContain("click Connect, then click Allow");
  });
});

describe("the pieces", () => {
  it("names the browser for the admin's list, and nothing more of the user agent", () => {
    expect(browserLabel("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36")).toBe("Chrome on macOS");
    expect(browserLabel("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 Edg/131.0.0.0")).toBe("Edge on Windows");
    expect(browserLabel("Mozilla/5.0 (X11; Linux x86_64; rv:133.0) Gecko/20100101 Firefox/133.0")).toBe("Firefox on Linux");
    expect(browserLabel("Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1")).toBe("Safari on iOS");
    expect(browserLabel("")).toBe("A browser");
  });

  it("takes only an invite's fragment, and reads any mode but team's as local", async () => {
    const steps: string[] = [];
    const h = { replaceState: (_s: unknown, _t: string, url: string) => void steps.push(url) };
    const at = (hash: string) => ({ hash, origin: "https://docs.example.com", pathname: "/r/one/", search: "?x=1" });
    expect(takeInvite(at(`#t=${"t".repeat(43)}`), h)).toBeNull();
    expect(takeInvite(at(`#i=${CODE}x`), h)).toBeNull();
    expect(takeInvite(at(`#i=${CODE}`), h)).toBe(CODE);
    expect(steps).toEqual(["https://docs.example.com/r/one/?x=1"]);
    const answering = (body: unknown, status = 200) => (async () => new Response(JSON.stringify(body), { status })) as typeof fetch;
    expect(await readMode(answering({ mode: "team" }))).toBe("team");
    expect(await readMode(answering({ mode: "local" }))).toBe("local");
    expect(await readMode(answering({ mode: "team" }, 404))).toBe("local");
    expect(await readMode((async () => new Response("<!doctype html>")) as typeof fetch)).toBe("local");
    expect(await readMode((async () => Promise.reject(new TypeError("Failed to fetch"))) as typeof fetch)).toBe("local");
  });

  it("claims as the web client with its label, and takes only a person's token back", async () => {
    const sent: unknown[] = [];
    const answering = (status: number, body: unknown) =>
      (async (url: RequestInfo | URL, init?: RequestInit) => (sent.push([String(url), init?.method, JSON.parse(String(init?.body))]), new Response(JSON.stringify(body), { status }))) as typeof fetch;
    expect(await claimInvite(CODE, "Chrome on macOS", answering(200, { token: PERSONAL, login: "alice" }))).toEqual({ ok: true, token: PERSONAL, login: "alice" });
    expect(sent).toEqual([["/invite/claim", "POST", { code: CODE, client: "web", label: "Chrome on macOS" }]]);
    expect(await claimInvite(CODE, "x", answering(404, {}))).toEqual({ ok: false, why: "used" });
    expect(await claimInvite(CODE, "x", answering(429, {}))).toEqual({ ok: false, why: "limited" });
    expect(await claimInvite(CODE, "x", answering(503, {}))).toEqual({ ok: false, why: "failed" });
    // A server's token, or anything else, isn't a person's: not kept.
    expect(await claimInvite(CODE, "x", answering(200, { token: SERVE, login: "alice" }))).toEqual({ ok: false, why: "failed" });
    expect(await claimInvite(CODE, "x", answering(200, { token: PERSONAL }))).toEqual({ ok: false, why: "failed" });
  });

  it("lists only a person's token as displaced, and reads back nothing else", () => {
    const browser = memoryStorage();
    displace(browser, SERVE);
    expect(browser.getItem("docsworth-displaced")).toBeNull();
    displace(browser, PERSONAL);
    displace(browser, PERSONAL);
    expect(displaced(browser)).toEqual([PERSONAL]);
    browser.setItem("docsworth-displaced", JSON.stringify([PERSONAL, SERVE, 42, "x"]));
    expect(displaced(browser)).toEqual([PERSONAL]);
    browser.setItem("docsworth-displaced", "{not json");
    expect(displaced(browser)).toEqual([]);
  });

  it("revokes only a person's token, and counts a 401 as revoked already", async () => {
    const sent: string[] = [];
    const answering = (status: number) => (async (url: RequestInfo | URL, init?: RequestInit) => (sent.push(`${init?.method} ${url}`), new Response("{}", { status }))) as typeof fetch;
    expect(await revokeToken(PERSONAL, answering(200))).toBe(true);
    expect(await revokeToken(PERSONAL, answering(401))).toBe(true);
    expect(await revokeToken(PERSONAL, answering(503))).toBe(false);
    expect(await revokeToken(SERVE, answering(200))).toBe(false);
    expect(sent).toEqual(["POST /me/revoke", "POST /me/revoke", "POST /me/revoke"]);
  });

  it("gives up on a revoke the server never answers, so Disconnect says so and lets go of the lock", async () => {
    // A front that takes the connection and never answers: only the request's signal ends it.
    const hanging = ((_url: RequestInfo | URL, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => init?.signal?.addEventListener("abort", () => reject(init.signal!.reason)))) as typeof fetch;
    const hung = new Promise<"hung">((r) => setTimeout(() => r("hung"), 3_000));
    expect(await Promise.race([revokeToken(PERSONAL, hanging, 50), hung])).toBe(false);
  });
});

describe("against a team server (R29)", () => {
  let origin = "";
  let cert = "";
  let child: ChildProcess;
  const replies: Record<string, unknown>[] = [];
  const settings = (window as unknown as { happyDOM: { settings: { fetch: { disableStrictSSL: boolean } } } }).happyDOM.settings.fetch;

  beforeAll(async () => {
    child = fork(join(process.cwd(), "packages/web/test/team-server.ts"), [], { execArgv: ["--import", "tsx"], cwd: process.cwd(), stdio: ["ignore", "ignore", "inherit", "ipc"] });
    child.on("message", (m: Record<string, unknown>) => void replies.push(m));
    ({ origin, cert } = await vi.waitFor(() => {
      const m = replies.find((x) => typeof x.origin === "string") as { origin: string; cert: string } | undefined;
      if (!m) throw new Error("not yet");
      return m;
    }, { timeout: 30_000 }));
    // happy-dom's fetch takes no CA of its own, so the app's requests in this file check no
    // certificate (the test front's is self-signed); browserFetch, the claim's, checks against it.
    settings.disableStrictSSL = true;
  }, 40_000);

  afterAll(async () => {
    settings.disableStrictSSL = false;
    await new Promise<void>((r) => {
      child.once("exit", () => r());
      child.disconnect();
    });
  });

  /** Asks the server: an invite link for `login`, or for a guest of that name, the tokens it holds, or to revoke `login`. */
  async function ask<T>(m: { invite: string } | { guest: string } | { tokens: true } | { revoke: string }, key: "link" | "tokens" | "revoked"): Promise<T> {
    const before = replies.length;
    child.send(m);
    return vi.waitFor(() => {
      const r = replies.slice(before).find((x) => key in x);
      if (!r) throw new Error("no reply yet");
      return r[key] as T;
    });
  }
  const tokens = () => ask<{ id: string; login: string; client: string; label: string }[]>({ tokens: true }, "tokens");

  /** Boots the app at `path` as a tab would, with what the browser keeps; waits for `text`. */
  async function boot(path: string, text: string | RegExp, browser = memoryStorage()) {
    setURL(`${origin}${path}`);
    const root = mounted();
    // The claim sends Origin as a browser does: happy-dom's fetch sends none on a POST.
    const tab = booter({ tab: memoryStorage(), browser, location, history, show: (view) => render(view, root), claimInvite: (code) => claimInvite(code, "Test browser", browserFetch(origin, cert)) });
    await tab.start();
    await vi.waitFor(() => expect(root.textContent).toMatch(text), { timeout: 8000 });
    return { root, browser, tab };
  }

  /** Connects a browser through an invite opened in it; its token, as the browser keeps it. */
  async function connected(login: string, path = "/", who: { invite: string } | { guest: string } = { invite: login }) {
    const link = await ask<string>(who, "link");
    const at = new URL(link);
    const { root, browser } = await boot(`${path}${at.hash}`, "Connect this browser to");
    button(root, "Connect").click();
    await vi.waitFor(() => expect(browser.getItem("docsworth-token")).toMatch(/^dwp_/), { timeout: 8000 });
    render(null, root);
    root.remove();
    return browser;
  }

  it("shows the invite screen with the code gone from the address bar, and claims nothing until Connect", async () => {
    const link = await ask<string>({ invite: "alice" }, "link");
    const before = await tokens();
    const { root, browser } = await boot(`/${new URL(link).hash}`, "Connect this browser to");
    expect(location.hash).toBe("");
    expect(location.href).toBe(`${origin}/`);
    await new Promise((r) => setTimeout(r, 200));
    expect(await tokens()).toEqual(before);
    button(root, "Connect").click();
    await vi.waitFor(() => expect(root.textContent).toContain("Knowledge repositories"), { timeout: 8000 });
    const after = await tokens();
    expect(after.length).toBe(before.length + 1);
    const made = after.find((t) => !before.some((b) => b.id === t.id))!;
    expect(made).toMatchObject({ login: "alice", client: "web" });
    expect(browser.getItem("docsworth-token")).toMatch(new RegExp(`^dwp_${made.id}_`));
  });

  it("connects with a pasted invite, from the team connect screen, which has no Connect of its own", async () => {
    const { root, browser } = await boot("/", "This server connects people by invite.");
    expect([...root.querySelectorAll("button")].map((b) => b.textContent)).toEqual(["Connect"]); // the form's, disabled until a paste
    expect(button(root, "Connect").disabled).toBe(true);
    const link = await ask<string>({ invite: "bob" }, "link");
    type(root.querySelector<HTMLInputElement>("input")!, link);
    await new Promise((r) => setTimeout(r, 0));
    button(root, "Connect").click();
    await vi.waitFor(() => expect(root.textContent).toContain("Knowledge repositories"), { timeout: 8000 });
    expect(browser.getItem("docsworth-token")).toMatch(/^dwp_/);
  });

  it("lists only the repos the person can access, and the app talks to /r/<name>/mcp", async () => {
    const browser = await connected("alice");
    const home = await boot("/", "Knowledge repositories", browser);
    await vi.waitFor(() => expect(home.root.querySelector(".dw-repos")?.textContent).toBe("alpha you can write"), { timeout: 8000 });
    render(null, home.root);
    home.root.remove();
    const repo = await boot("/r/alpha/settings", "Connected as @alice", browser);
    await vi.waitFor(() => expect(repo.root.textContent).toContain("GitHub, as @alice"), { timeout: 8000 });
    // The other repo answers as one that doesn't exist.
    render(null, repo.root);
    repo.root.remove();
    await boot("/r/beta/", "There's no repository named beta on this server.", browser);
  });

  it("keeps each person's pages apart in one browser, by account id, and each repository's", async () => {
    const browser = await connected("alice");
    const entries = () => Array.from({ length: browser.length }, (_, i) => browser.key(i)!).filter((k) => k.startsWith("docsworth.personal:"));
    const alice = await boot("/r/alpha/p/rb-deploy-prod", "Deploy to production", browser);
    (await vi.waitFor(() => alice.root.querySelector<HTMLButtonElement>(".dw-star") ?? Promise.reject(new Error("no star yet")), { timeout: 8000 })).click();
    await vi.waitFor(() => expect(alice.root.querySelector(".dw-side-group summary")?.textContent).toBe("Starred"), { timeout: 8000 });
    expect(entries()).toEqual(["docsworth.personal:alpha:101"]);
    render(null, alice.root);
    alice.root.remove();
    // Bob connects in this browser with an invite, and no one disconnected.
    browser.setItem("docsworth-token", (await connected("bob")).getItem("docsworth-token")!);
    const bob = await boot("/r/alpha/p/rb-rollback-deploy", "Roll back a deploy", browser);
    await vi.waitFor(() => expect(entries().sort()).toEqual(["docsworth.personal:alpha:101", "docsworth.personal:alpha:202"]), { timeout: 8000 });
    await new Promise((r) => setTimeout(r, 200));
    expect(bob.root.querySelector(".dw-side-group")).toBeNull();
    expect(browser.getItem("docsworth.personal:alpha:202")).not.toContain("rb-deploy-prod");
  });

  it("makes a link in Settings for another browser, which connects as the same person", async () => {
    const browser = await connected("alice");
    const { root } = await boot("/r/alpha/settings", "Connected as @alice", browser);
    button(root, "Make a link").click();
    const link = await vi.waitFor(() => {
      const v = root.querySelector<HTMLInputElement>('input[aria-label="The link"]')?.value;
      if (!v) throw new Error("no link yet");
      return v;
    }, { timeout: 8000 });
    expect(link).toMatch(new RegExp(`^${origin.replace(/\./g, "\\.")}/#i=[A-Za-z0-9_-]{22}$`));
    // Copied by a button, and by hand where the browser won't.
    expect(root.textContent).toContain("or into Docsworth opened from an iPhone's home screen");
    const copied: string[] = [];
    let refuse = false;
    vi.stubGlobal("navigator", { userAgent: "", clipboard: { writeText: async (t: string) => (refuse ? Promise.reject(new Error("denied")) : void copied.push(t)) } });
    button(root, "Copy").click();
    await vi.waitFor(() => expect(root.textContent).toContain("Copied. It works once, until"));
    expect(copied).toEqual([link]);
    refuse = true;
    button(root, "Copy").click();
    await vi.waitFor(() => expect(root.textContent).toContain("The browser didn't let it be copied: select it above. It works once, until"));
    vi.unstubAllGlobals();
    render(null, root);
    root.remove();
    const other = memoryStorage();
    const second = await boot(`/${new URL(link).hash}`, "Connect this browser to", other);
    button(second.root, "Connect").click();
    await vi.waitFor(() => expect(second.root.textContent).toContain("Knowledge repositories"), { timeout: 8000 });
    expect(other.getItem("docsworth-token")).not.toBe(browser.getItem("docsworth-token"));
    // Disconnecting the first ends the second with it, as Settings says it does.
    const ids = [browser, other].map((b) => /^dwp_([A-Za-z0-9_-]{12})_/.exec(b.getItem("docsworth-token")!)![1]!);
    expect((await tokens()).map((t) => t.id)).toEqual(expect.arrayContaining(ids));
    render(null, second.root);
    second.root.remove();
    const again = await boot("/r/alpha/settings", "Connected as @alice", browser);
    expect(again.root.textContent).toContain("Disconnecting this browser disconnects what you connected with it too.");
    button(again.root, "Disconnect this browser").click();
    await vi.waitFor(() => expect(again.root.textContent).toContain("This server connects people by invite."), { timeout: 8000 });
    expect((await tokens()).filter((t) => ids.includes(t.id))).toEqual([]);
  });

  for (const [where, path, ready] of [
    ["Settings", "/r/alpha/settings", "Connected as @alice"],
    ["the repo home", "/", "Knowledge repositories"],
  ] as const)
    it(`revokes the token on the server when Disconnect is clicked in ${where}`, async () => {
      const browser = await connected("alice");
      const id = /^dwp_([A-Za-z0-9_-]{12})_/.exec(browser.getItem("docsworth-token")!)![1]!;
      expect((await tokens()).map((t) => t.id)).toContain(id);
      const { root } = await boot(path, ready, browser);
      await vi.waitFor(() => expect(root.textContent).toContain("Disconnect this browser"), { timeout: 8000 });
      button(root, "Disconnect this browser").click();
      await vi.waitFor(() => expect(root.textContent).toContain("This server connects people by invite."), { timeout: 8000 });
      expect((await tokens()).map((t) => t.id)).not.toContain(id);
      expect(browser.getItem("docsworth-token")).toBeNull();
      expect(root.textContent).not.toContain("the server hasn't revoked it");
    });

  /** Watches the app's requests. What it returns waits until none is under way, and none has begun for 200 ms. */
  function watchRequests() {
    const real = globalThis.fetch;
    let underWay = 0;
    let begun = 0;
    vi.stubGlobal("fetch", async (...args: Parameters<typeof fetch>) => {
      underWay++;
      begun++;
      try {
        // Answered once its body is here: the app asks for more by what it reads there.
        const res = await real(...args);
        return new Response((await res.text()) || null, { status: res.status, headers: res.headers });
      } finally {
        underWay--;
      }
    });
    return async () => {
      for (let seen = -1; underWay || seen !== begun; await new Promise((r) => setTimeout(r, 200))) seen = underWay ? -1 : begun;
    };
  }

  it("shows the refused screen at the next click once the person is revoked, not an error in the page (the real run's step 9)", async () => {
    const browser = await connected("alice");
    const quiet = watchRequests();
    const { root } = await boot("/r/alpha/", "Knowledge overview", browser);
    // The overview asks for more once it's drawn. An answer that came after the revoke would show the screen before the click.
    await quiet();
    const id = /^dwp_([A-Za-z0-9_-]{12})_/.exec(browser.getItem("docsworth-token")!)![1]!;
    expect(await ask<string[]>({ revoke: "alice" }, "revoked")).toContain(id);
    expect(root.textContent).toContain("Knowledge overview");
    const pages = [...root.querySelectorAll("a")].find((a) => a.textContent === "All pages")!;
    pages.click();
    await vi.waitFor(() => expect(root.textContent).toContain("This browser's token no longer works."), { timeout: 8000 });
    expect(root.textContent).toContain("It was revoked, or went unused too long. Ask this server's admin for a new invite");
    expect(root.textContent).not.toContain("docsworth serve");
  });

  describe("as a guest, who has no GitHub account", () => {
    /** Each tool the app calls from now on, with what was wrong with its answer. */
    function watchCalls() {
      const calls: { tool: string; wrong?: string }[] = [];
      const real = globalThis.fetch;
      vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
        const res = await real(input, init);
        const body = typeof init?.body === "string" ? JSON.parse(init.body) : null;
        if (body?.method !== "tools/call") return res;
        const text = await res.text();
        const said = JSON.parse(/^data: (.*)$/m.exec(text)?.[1] ?? text);
        const wrong = said.error?.message ?? (said.result?.isError ? JSON.stringify(said.result.structuredContent ?? said.result.content) : undefined);
        calls.push({ tool: body.params.name, ...(wrong ? { wrong } : {}) });
        return new Response(text, { status: res.status, headers: res.headers });
      });
      return calls;
    }
    const shut = (root: HTMLElement) => (render(null, root), root.remove());
    const links = (root: HTMLElement) => [...root.querySelectorAll("a, button")].map((a) => a.textContent!.trim());

    it("every screen asks only for what they're answered, and offers no change to a page", async () => {
      const browser = await connected("", "/", { guest: "Sam Lee" });
      const calls = watchCalls();
      for (const [path, text] of [
        ["/", "Knowledge repositories"],
        ["/r/alpha/", /the \d+ pages Sam Lee \(guest\) can see/],
        ["/r/alpha/pages", "All pages"],
        ["/r/alpha/search?q=deploy", "Deploy to production"],
        ["/r/alpha/p/rb-deploy-prod", "Deploy to production"],
        ["/r/alpha/p/rb-deploy-prod/graph", "Deploy to production"],
        ["/r/alpha/p/svc-payments", "Payments API"],
        ["/r/alpha/folder?path=runbooks", "Deploy to production"],
        ["/r/alpha/t/platform", "platform"],
        ["/r/alpha/graph", "graph"],
      ] as const) {
        const { root } = await boot(path, text, browser);
        // What's asked for once who this is, and the page, are known.
        for (let n = -1; n !== calls.length; await new Promise((r) => setTimeout(r, 150))) n = calls.length;
        expect(links(root).filter((l) => /^(Edit|New page here|Capture|Retire.*|Verify.*|I followed this.*|It worked.*|Move.*|Make a copy.*|\+|Go through.*)$/.test(l)), path).toEqual([]);
        expect(root.textContent, path).not.toMatch(/@null|undefined|Docsworth pro adds/);
        shut(root);
      }
      expect(calls.filter((c) => c.wrong)).toEqual([]);
      expect(calls.length).toBeGreaterThan(20);
    }, 90_000);

    it("says in Settings who they are and until when, and how another browser is connected", async () => {
      const browser = await connected("", "/", { guest: "Ana" });
      const { root } = await boot("/r/alpha/settings", "Connected as Ana, a guest until", browser);
      await vi.waitFor(() => expect(root.textContent).toContain("a guest, as Ana: the pages everyone here may read"), { timeout: 8000 });
      expect(root.textContent).toMatch(/a guest until \d{4}-\d\d-\d\d\. Ask whoever invited you to renew it\./);
      expect([...root.querySelectorAll("h3")].map((h) => h.textContent)).toContain("Connect another browser");
      expect(root.textContent).not.toMatch(/extension|Docsworth pro|In the editor|Editing or writing/);
      button(root, "Make a link").click();
      await vi.waitFor(() => expect(root.querySelector<HTMLInputElement>('input[aria-label="The link"]')?.value).toMatch(/#i=/), { timeout: 8000 });
    }, 30_000);

    it("finds at an address that changes a page, or makes one, that guests don't", async () => {
      const browser = await connected("", "/", { guest: "Sam Lee" });
      const calls = watchCalls();
      for (const path of ["/r/alpha/p/rb-deploy-prod/edit", "/r/alpha/capture", "/r/alpha/capture?from=rb-deploy-prod"]) shut((await boot(path, "Guests don't change pages", browser)).root);
      expect(calls.filter((c) => c.wrong)).toEqual([]);
    }, 30_000);

    /** A policy that refuses them `ui_capabilities`, as one that gives `list` to a team alone does. */
    const refuseCapabilities = () => {
      const real = globalThis.fetch;
      vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
        const body = typeof init?.body === "string" ? JSON.parse(init.body) : null;
        if (body?.params?.name !== "ui_capabilities") return real(input, init);
        const error = { error: { code: "forbidden", message: "policy allows `list` only for @acme/platform" } };
        return new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { isError: true, content: [{ type: "text", text: JSON.stringify(error) }], structuredContent: error } }), { status: 200, headers: { "content-type": "application/json" } });
      });
    };

    it("is known for one where the server won't say who they are with the rest: nothing is drawn or asked that's refused them", async () => {
      const browser = await connected("", "/", { guest: "Sam Lee" });
      refuseCapabilities();
      const calls = watchCalls();
      const { root } = await boot("/r/alpha/p/rb-deploy-prod", "Deploy to production", browser);
      for (let n = -1; n !== calls.length; await new Promise((r) => setTimeout(r, 150))) n = calls.length;
      expect(calls.map((c) => c.tool)).not.toContain("ui_gone");
      expect(links(root).filter((l) => /^(Edit|New page here|Retire.*|Verify.*|Move.*)$/.test(l))).toEqual([]);
      shut(root);
      await boot("/r/alpha/p/rb-deploy-prod/edit", "Guests don't change pages", browser);
    }, 30_000);

    it("isn't what someone on GitHub is taken for where the server won't say who they are: a policy can refuse them that", async () => {
      const browser = await connected("alice");
      refuseCapabilities();
      const calls = watchCalls();
      const { root } = await boot("/r/alpha/p/rb-deploy-prod", "Deploy to production", browser);
      await vi.waitFor(() => expect(calls.map((c) => c.tool)).toContain("ui_gone"), { timeout: 8000 });
      expect(links(root)).toContain("Edit");
      shut(root);
      await boot("/r/alpha/p/rb-deploy-prod/edit", /Checking for your open pull request|Loading the page|Edit/, browser);
      expect(document.body.textContent).not.toContain("Guests don't change pages");
    }, 30_000);

    it("keeps their lists by their own id, apart from a person's", async () => {
      const browser = await connected("", "/", { guest: "Sam Lee" });
      await boot("/r/alpha/p/rb-deploy-prod", "Deploy to production", browser);
      await vi.waitFor(() => expect(Array.from({ length: browser.length }, (_, i) => browser.key(i)!).filter((k) => k.startsWith("docsworth.personal:"))).toEqual([expect.stringMatching(/^docsworth\.personal:alpha:guest-[0-9a-f]{16}$/)]), { timeout: 8000 });
    }, 30_000);
  });

  it("shows a refused token's screen in team words, with no pairing", async () => {
    const browser = memoryStorage();
    browser.setItem("docsworth-token", PERSONAL); // a person's token this server never issued
    const { root } = await boot("/r/alpha/", "This browser's token no longer works.", browser);
    expect(root.textContent).toContain("It was revoked, or went unused too long. Ask this server's admin for a new invite");
    expect(root.textContent).not.toContain("Click Connect");
  });
});

/** Fetch over node:https, trusting `ca`, sending `Origin` as a browser does on a POST (happy-dom's fetch sends none). */
function browserFetch(origin: string, ca: string): typeof fetch {
  return ((input: string | URL, init: RequestInit = {}) =>
    new Promise<Response>((done, fail) => {
      const url = new URL(String(input), origin);
      const req = request({ host: url.hostname, port: url.port, path: url.pathname, method: init.method ?? "GET", ca, headers: { ...(init.headers as Record<string, string>), host: url.host, origin } }, (res) => {
        let body = "";
        res.on("data", (d: Buffer) => (body += d));
        res.on("end", () => done(new Response(body, { status: res.statusCode, headers: { "content-type": "application/json" } })));
      });
      req.on("error", fail);
      req.end(init.body as string | undefined);
    })) as typeof fetch;
}
