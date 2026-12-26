import type { VNode } from "preact";
import { render } from "preact";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/app.js";
import { browserLabel, type Claimed } from "../src/auth.js";
import { booter, followBrowser, memoryStorage } from "../src/boot.js";
import { type PageState, sayState } from "../src/page-state.js";
import { clientWith, container, open, origin, PAGE, servingAcme, TOKEN, waitFor } from "./comment-app.js";

// What the page says of itself to the Mac app (docs/security-model.md, "The web app"): whether it's
// connected, or why not, on <html data-dw-state>, said before the screen that shows it; and the page's title,
// on <html data-dw-title>, never in document.title or storage, which a browser keeps on disk.

type Props = { client: unknown; unrevoked?: boolean; reason?: string; onRevoke?: () => Promise<boolean>; onDisconnect?: () => unknown; onPaired?: (t: string) => void; onRefused?: () => void };

const ORIGIN = "https://docs.example.com";
const CODE = "AbCdEfGhIjKlMnOp01-_xy";
const SERVE = "k".repeat(43);
const FIRST = `dwp_${"i".repeat(12)}_${"s".repeat(43)}`;
const SECOND = `dwp_${"j".repeat(12)}_${"t".repeat(43)}`;

/** One browser's tabs: what one writes, the others hear of, as `storage` events tell them (never the tab that wrote). */
function oneBrowser() {
  const store = memoryStorage();
  const tabs: { hear: (key: string) => void }[] = [];
  function open(opts: { hash?: string; claim?: string | null; invite?: Claimed; revoke?: (t: string) => boolean | Promise<boolean>; exclusive?: <T>(fn: () => Promise<T>) => Promise<T> } = {}) {
    /** Each state it has gone through. */
    const said: PageState[] = [];
    /** Each state, the token the browser held as it was said, and how many screens had been shown. */
    const when: [PageState, string | null, number][] = [];
    const shown: VNode<Props>[] = [];
    const me = { hear: (_: string) => {} };
    const tell = (key: string) => tabs.forEach((t) => t !== me && t.hear(key));
    const browser: Storage = Object.assign(Object.create(store) as Storage, {
      getItem: (k: string) => store.getItem(k),
      key: (i: number) => store.key(i),
      setItem: (k: string, v: string) => (store.setItem(k, v), tell(k)),
      removeItem: (k: string) => {
        if (store.getItem(k) === null) return;
        store.removeItem(k);
        tell(k);
      },
    });
    Object.defineProperty(browser, "length", { get: () => store.length });
    const t = booter({
      tab: memoryStorage(),
      browser,
      location: { hash: opts.hash ?? "", origin: ORIGIN, pathname: "/", search: "" },
      history: { replaceState: () => {} },
      show: (v) => void shown.push(v as VNode<Props>),
      say: (s) => {
        if (s === said.at(-1)) return; // said again as a screen is drawn again: the attribute is as it was
        said.push(s);
        when.push([s, store.getItem("docsworth-token"), shown.length]);
      },
      claim: async () => opts.claim ?? null,
      claimInvite: async () => opts.invite ?? { ok: false, why: "used" },
      revoke: async (tok) => (opts.revoke ?? (() => true))(tok),
      ...(opts.exclusive ? { exclusive: opts.exclusive } : {}),
      mode: async () => "team",
    });
    followBrowser({ addEventListener: (_: string, fn: (e: StorageEvent) => void) => void (me.hear = (key) => fn({ key } as StorageEvent)) } as unknown as Window, t);
    tabs.push(me);
    return { t, said, when, shown, state: () => said.at(-1), last: () => shown.at(-1)!.props };
  }
  return { store, open };
}

describe("whether the page is connected, or why not", () => {
  it("says none, then connected once a token is kept, and connected from the start in the next tab", async () => {
    const b = oneBrowser();
    const tab = b.open();
    await tab.t.start();
    expect(tab.when).toEqual([["none", null, 0]]);
    tab.last().onPaired!(SERVE);
    expect(tab.when.at(-1)).toEqual(["connected", SERVE, 1]);
    const next = b.open();
    await next.t.start();
    expect(next.said).toEqual(["connected"]);
  });

  it("says connecting while a link's code is traded, and connected only once the token it got is kept", async () => {
    const tab = oneBrowser().open({ hash: `#c=${CODE}`, claim: SERVE });
    await tab.t.start();
    expect(tab.when).toEqual([["connecting", null, 0], ["connected", SERVE, 1]]);
    const late = oneBrowser().open({ hash: `#c=${CODE}` });
    await late.t.start();
    expect(late.said).toEqual(["connecting", "expired"]);
  });

  it("says refused when the server refuses its token, which the browser still keeps", async () => {
    const b = oneBrowser();
    b.store.setItem("docsworth-token", SERVE);
    const tab = b.open();
    await tab.t.start();
    tab.last().onRefused!();
    expect(tab.when).toEqual([["connected", SERVE, 0], ["refused", SERVE, 1]]);
  });

  it("stays disconnected after a Disconnect, in another tab, a new one and after a reload, until a token is kept", async () => {
    for (const token of [SERVE, FIRST]) {
      const b = oneBrowser();
      b.store.setItem("docsworth-token", token);
      const [one, two] = [b.open(), b.open()];
      await one.t.start();
      await two.t.start();
      await one.last().onDisconnect!();
      expect(one.when.at(-1), token).toEqual(["disconnected", null, 1]);
      // The other tab never said anything else between: it found the mark there as the token went.
      expect(two.said, token).toEqual(["connected", "disconnected"]);
      const reloaded = b.open();
      await reloaded.t.start();
      expect(reloaded.said, token).toEqual(["disconnected"]);
      reloaded.last().onPaired!(SERVE);
      expect([one.state(), two.state(), reloaded.state()], token).toEqual(["connected", "connected", "connected"]);
      // And with that token refused later, it says so: the Disconnect is over.
      reloaded.last().onRefused!();
      expect(reloaded.state(), token).toBe("refused");
    }
  });

  it("says disconnected, not refused, in a tab whose call came back refused before it heard of the Disconnect", async () => {
    const b = oneBrowser();
    b.store.setItem("docsworth-token", FIRST);
    let other!: ReturnType<typeof b.open>;
    // The revoke lands, and the other tab's next call is refused, before the token goes.
    const one = b.open({ revoke: () => (other.last().onRefused!(), true) });
    other = b.open();
    await one.t.start();
    await other.t.start();
    await one.last().onDisconnect!();
    expect(other.said).toEqual(["connected", "refused", "disconnected"]);
  });

  it("says unrevoked when the server didn't take a Disconnect's revoke, everywhere, until Try again ends it", async () => {
    const b = oneBrowser();
    b.store.setItem("docsworth-token", FIRST);
    let up = false;
    const asked: string[] = [];
    const revoke = (t: string) => (asked.push(t), up);
    const [one, two] = [b.open({ revoke }), b.open({ revoke })];
    await one.t.start();
    await two.t.start();
    await one.last().onDisconnect!();
    expect(one.when.at(-1)).toEqual(["unrevoked", null, 1]);
    expect(two.said).toEqual(["connected", "unrevoked"]);
    const reloaded = b.open({ revoke });
    await reloaded.t.start();
    expect([reloaded.state(), reloaded.last().unrevoked]).toEqual(["unrevoked", true]);
    expect(await reloaded.last().onRevoke!()).toBe(false);
    expect([reloaded.state(), reloaded.last().unrevoked]).toEqual(["unrevoked", true]);
    up = true;
    expect(await reloaded.last().onRevoke!()).toBe(true);
    expect(asked).toEqual([FIRST, FIRST, FIRST]);
    expect([one, two, reloaded].map((t) => [t.state(), t.last().unrevoked])).toEqual(Array(3).fill(["disconnected", false]));
  });

  it("still has the first invite's token to revoke when an admin revokes the second's", async () => {
    const b = oneBrowser();
    b.store.setItem("docsworth-token", FIRST);
    const asked: string[] = [];
    const tab = b.open({ hash: `#i=${CODE}`, invite: { ok: true, token: SECOND, login: "alice" }, revoke: (t) => (asked.push(t), true) });
    await tab.t.start();
    // The invite's screen: this browser is connected, by the first.
    expect(tab.state()).toBe("connected");
    await (tab.shown.at(-1)!.props as unknown as { onConnect: () => Promise<Claimed> }).onConnect();
    expect([tab.said, b.store.getItem("docsworth-token")]).toEqual([["connected"], SECOND]);
    tab.last().onRefused!();
    expect([tab.state(), tab.last().reason, tab.last().unrevoked]).toEqual(["unrevoked", "refused", true]);
    expect(await tab.last().onRevoke!()).toBe(true);
    // Only the first: the second is the one the browser still keeps, refused already.
    expect(asked).toEqual([FIRST]);
    expect([tab.state(), tab.last().unrevoked, b.store.getItem("docsworth-token")]).toEqual(["refused", false, SECOND]);
  });

  it("follows the browser's connection on the invite screen, keeping the screen and its invite", async () => {
    const b = oneBrowser();
    const invite = b.open({ hash: `#i=${CODE}` });
    await invite.t.start();
    const other = b.open();
    await other.t.start();
    other.last().onPaired!(FIRST);
    await other.last().onDisconnect!();
    expect(invite.said).toEqual(["none", "connected", "disconnected"]);
    expect(invite.shown).toHaveLength(1);
  });

  it("revokes what's left under the lock Disconnect takes", async () => {
    const b = oneBrowser();
    b.store.setItem("docsworth-displaced", JSON.stringify([FIRST]));
    let locked = false;
    const under: boolean[] = [];
    const tab = b.open({
      revoke: () => (under.push(locked), true),
      exclusive: async (fn) => {
        locked = true;
        try {
          return await fn();
        } finally {
          under.push(b.store.getItem("docsworth-displaced") === null);
          locked = false;
        }
      },
    });
    await tab.t.start();
    await tab.last().onRevoke!();
    expect(under).toEqual([true, true]);
  });
});

afterEach(() => {
  delete document.documentElement.dataset.dwState;
  delete document.documentElement.dataset.dwTitle;
});

describe("Try again, on the page", () => {
  it("shows on a team's screen even when the server can't say it's one, tries again, and goes once nothing is left", async () => {
    const root = document.body.appendChild(document.createElement("div"));
    const button = (text: string) => [...root.querySelectorAll("button")].find((b) => b.textContent === text);
    const browser = memoryStorage();
    browser.setItem("docsworth-token", FIRST);
    let up = false;
    const t = booter({
      tab: memoryStorage(),
      browser,
      location: { hash: "", origin: ORIGIN, pathname: "/", search: "" },
      history: { replaceState: () => {} },
      show: (v) => render(v, root),
      say: sayState,
      revoke: async () => up,
      // The server is away: its mode reads as local, which has no invites and nothing to revoke.
      mode: async () => "local",
    });
    vi.stubGlobal("fetch", async () => Promise.reject(new TypeError("Failed to fetch")));
    try {
      browser.setItem("docsworth-displaced", JSON.stringify([FIRST]));
      browser.removeItem("docsworth-token");
      await t.start();
      expect(document.documentElement.dataset.dwState).toBe("unrevoked");
      expect(root.textContent).toContain("A token this browser no longer uses may still work wherever it was copied: the server hasn't revoked it.");
      expect(root.textContent).toContain("Invite link");
      const field = root.querySelector<HTMLInputElement>("input")!;
      field.value = "half typed";
      field.dispatchEvent(new Event("input", { bubbles: true }));
      button("Try again")!.click();
      await vi.waitFor(() => expect(root.textContent).toContain("The server didn't revoke it. Try again in a moment."));
      up = true;
      button("Try again")!.click();
      await vi.waitFor(() => expect(root.textContent).not.toContain("may still work"));
      expect(document.documentElement.dataset.dwState).toBe("none");
      // The same screen, drawn again: what was typed in it stays.
      expect([root.querySelector("input"), field.value]).toEqual([field, "half typed"]);
    } finally {
      vi.unstubAllGlobals();
      render(null, root);
      root.remove();
    }
  });
});

describe("the page's title", () => {
  servingAcme();
  const title = () => document.documentElement.dataset.dwTitle;
  const DEPLOY = "Deploy to production";
  const setURL = (path: string) => {
    (window as unknown as { happyDOM: { setURL(u: string): void } }).happyDOM.setURL(`${origin}${path}`);
    window.dispatchEvent(new PopStateEvent("popstate"));
  };

  it("is on the page while the page is, and never in document.title or what the browser keeps", async () => {
    document.title = "Docsworth";
    let answer!: () => void;
    const held = new Promise<void>((r) => (answer = r));
    const c = clientWith();
    const real = c.client.call.bind(c.client);
    c.client.call = (async (name: string, args?: Record<string, unknown>) => (name === "ui_page" && (await held), real(name, args))) as typeof c.client.call;
    await open(c.client, `/p/${PAGE}`, "Loading", { personal: { storage: localStorage, token: TOKEN, connected: () => true } });
    expect(title()).toBeUndefined(); // not loaded yet
    answer();
    await waitFor(() => expect(title()).toBe(DEPLOY));
    const kept = () => [localStorage, sessionStorage].flatMap((s) => Array.from({ length: s.length }, (_, i) => `${s.key(i)}=${s.getItem(s.key(i)!)}`)).join("\n");
    await waitFor(() => expect(kept()).toContain(PAGE)); // it remembers the page, by its id
    expect(kept()).not.toContain(DEPLOY);
    expect(document.title).toBe("Docsworth");
    // On its edit screen too; then another screen of the app, with no page and no title.
    setURL(`/p/${PAGE}/edit`);
    await waitFor(() => expect(container.textContent).toContain("Loading"));
    await waitFor(() => expect(title()).toBe(DEPLOY));
    setURL("/");
    await waitFor(() => expect(container.textContent).toContain("Knowledge overview"));
    expect(title()).toBeUndefined();
  });

  it("is the title an old version, or two compared, had", async () => {
    const commit = { sha: "a".repeat(40), date: "2026-10-01", author: "sam" };
    const side = { title: "Deploying, as it was", content: "Then." };
    const { client } = clientWith({ ui_history: (a) => ({ checked: true, commit, path: "knowledge/x.md", acl: "internal", links: {}, attachments: 0, broken: [], version: side, before: { ...side, title: "Deploying, before that" }, after: { absent: true }, ...(a.at || a.from ? {} : { commits: [] }) }) });
    await open(client, `/p/${PAGE}/version/${"a".repeat(40)}`, "version");
    await waitFor(() => expect(title()).toBe(side.title));
    setURL(`/p/${PAGE}/compare/${"b".repeat(40)}/${"a".repeat(40)}`);
    await waitFor(() => expect(container.textContent).toContain("Compare versions"));
    await waitFor(() => expect(title()).toBe("Deploying, before that"));
    setURL("/settings");
    await waitFor(() => expect(title()).toBeUndefined());
  });

  it("goes with the screen that replaces the app", async () => {
    await open(undefined, `/p/${PAGE}`);
    await waitFor(() => expect(title()).toBe(DEPLOY));
    render(<App key={2} client={null} />, container);
    expect(title()).toBeUndefined();
  });
});

it("names the Mac app for the admin's list, by the name it adds to WebKit's own", () => {
  expect(browserLabel("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) DocsworthApp/1.0.0")).toBe("Docsworth app on macOS");
  expect(browserLabel("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15")).toBe("Safari on macOS");
});
