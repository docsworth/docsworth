import { render } from "preact";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Invite, NoToken, type NoTokenReason } from "../src/app.js";
import { askToKeep, browserLabel, type Claimed, overHomeBar, type Place, runningIn } from "../src/auth.js";
import { booter, memoryStorage } from "../src/boot.js";
import { CouldntLoad, ReloadApp, ReloadButton, staysConnected, useFreshSession } from "../src/home-screen.js";
import { setLeaveGuard } from "../src/router.js";

// The app where a phone's home screen has a say: what it's called in the admin's list, which way it
// sends someone's invite, how long it says a connection lasts, and the reload button it doesn't have.
// team.test.tsx has the joining itself, against a real team server.

const CODE = "AbCdEfGhIjKlMnOp01-_xy";
const PERSONAL = `dwp_${"i".repeat(12)}_${"s".repeat(43)}`;
const ORIGIN = "https://docs.example.com";

/** What each calls itself. On the home screen an iPhone leaves Safari's name out; an iPad is a Mac with a touch screen. */
const NAMES = {
  iphone: { userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/27.0 Mobile/15E148 Safari/604.1", maxTouchPoints: 5, standalone: false },
  iphoneChrome: { userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/146.0.0.0 Mobile/15E148 Safari/604.1", maxTouchPoints: 5, standalone: false },
  iphoneHome: { userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148", maxTouchPoints: 5, standalone: true },
  ipad: { userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/27.0 Safari/605.1.15", maxTouchPoints: 5, standalone: false },
  ipadHome: { userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko)", maxTouchPoints: 5, standalone: true },
  android: { userAgent: "Mozilla/5.0 (Linux; Android 16; Pixel 9) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/146.0.0.0 Mobile Safari/537.36", maxTouchPoints: 5 },
  macSafari: { userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/27.0 Safari/605.1.15", maxTouchPoints: 0 },
  macChrome: { userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/146.0.0.0 Safari/537.36", maxTouchPoints: 0 },
};
type Name = keyof typeof NAMES;
const IN_A_BROWSER: Name[] = ["iphone", "iphoneChrome", "ipad"];
const ON_THE_HOME_SCREEN: Name[] = ["iphoneHome", "ipadHome"];
const COMPUTERS: Name[] = ["macSafari", "macChrome"];

/** From here on, the test is in one of them; `installed` is what Chrome and Safari on a Mac answer the media query. */
function be(name: Name, { installed = false, clipboard }: { installed?: boolean; clipboard?: (text: string) => Promise<void> } = {}) {
  vi.stubGlobal("navigator", { ...NAMES[name], ...(clipboard ? { clipboard: { writeText: clipboard } } : {}) });
  vi.stubGlobal("matchMedia", (q: string) => ({ matches: installed && q === "(display-mode: standalone)", addEventListener() {}, removeEventListener() {} }));
}

let root: HTMLElement;
beforeEach(() => void document.body.appendChild((root = document.createElement("div"))));
afterEach(() => {
  render(null, root);
  root.remove();
  sessionStorage.clear();
  vi.unstubAllGlobals();
});
const text = () => root.textContent!.replace(/\s+/g, " ");
const button = (label: string) => [...root.querySelectorAll("button")].find((b) => b.textContent === label);
const tick = () => new Promise((r) => setTimeout(r, 0));

describe("where the app runs", () => {
  it("is one of three systems, installed or not, an iPad told from a Mac by its touch screen", () => {
    const at = (name: Name, installed = false) => {
      be(name, { installed });
      const { system, installed: own } = runningIn();
      return `${system}${own ? ", installed" : ""}`;
    };
    expect(IN_A_BROWSER.map((n) => at(n))).toEqual(["ios", "ios", "ios"]);
    expect(ON_THE_HOME_SCREEN.map((n) => at(n))).toEqual(["ios, installed", "ios, installed"]);
    expect([at("android"), at("android", true), at("macSafari"), at("macChrome", true)]).toEqual(["android", "android, installed", "computer", "computer, installed"]);
  });

  it("names an iPhone's and an iPad's app apart from their browser, and Android's as Chrome, whose connection it shares (R19)", () => {
    const label = (name: Name, installed = false) => {
      be(name, { installed });
      return browserLabel(navigator.userAgent, runningIn());
    };
    expect(ON_THE_HOME_SCREEN.map((n) => label(n))).toEqual(["Home screen on iOS", "Home screen on iOS"]);
    expect([label("iphone"), label("ipad")]).toEqual(["Safari on iOS", "Safari on iOS"]);
    expect([label("android"), label("android", true)]).toEqual(["Chrome on Android", "Chrome on Android"]);
    expect([label("macSafari"), label("macSafari", true), label("macChrome")]).toEqual(["Safari on macOS", "Safari on macOS", "Chrome on macOS"]);
  });

  it("is over an iPhone's home bar only from the home screen, either way up, and not where there's a button instead", () => {
    const mini = { width: 375, height: 812 };
    const over = (name: Name, screen = mini, installed = false) => (be(name, { installed }), overHomeBar(runningIn(), screen));
    expect([over("iphoneHome"), over("iphoneHome", { width: 812, height: 375 }), over("ipadHome", { width: 820, height: 1180 })]).toEqual([true, true, true]);
    // Zoomed, the same phone says it's smaller than some with a button.
    expect(over("iphoneHome", { width: 320, height: 693 })).toBe(true);
    for (const [width, height] of [[320, 568], [375, 667], [414, 736], [736, 414]] as const) expect(over("iphoneHome", { width, height }), String(width)).toBe(false);
    expect([over("iphone"), over("android", mini, true), over("macSafari", { width: 1512, height: 982 }, true)]).toEqual([false, false, false]);
  });

  it("asks to keep its storage only as an installed app, and a refusal changes nothing (R18)", async () => {
    const asked: Place[] = [];
    const ask = (at: Place) => askToKeep(at, { persist: async () => (asked.push(at), Promise.reject(new Error("no"))) });
    for (const system of ["ios", "android", "computer"] as const) for (const installed of [true, false]) ask({ system, installed });
    await tick();
    expect(asked).toEqual([{ system: "ios", installed: true }, { system: "android", installed: true }, { system: "computer", installed: true }]);
    vi.stubGlobal("navigator", {}); // an old browser has none
    expect(() => askToKeep({ system: "ios", installed: true })).not.toThrow();
  });

  it("asks once connected, once, and never from the connect screen", async () => {
    vi.stubGlobal("fetch", async () => Promise.reject(new TypeError("Failed to fetch")));
    const browser = memoryStorage();
    let asked = 0;
    const tab = booter({ tab: memoryStorage(), browser, location: { hash: "", origin: ORIGIN, pathname: "/", search: "" }, history: { replaceState: () => {} }, show: () => {}, mode: async () => "team", keep: () => void asked++ });
    await tab.start();
    expect(asked).toBe(0);
    browser.setItem("docsworth-token", PERSONAL);
    tab.follow();
    expect(asked).toBe(1);
    tab.boot(null);
    tab.follow();
    expect(asked).toBe(1);
  });
});

describe("how long it stays connected (R17)", () => {
  const says = (name: Name, team = true, installed = false) => {
    be(name, { installed });
    return staysConnected(team);
  };
  const EVERYWHERE = "this browser stays connected, in every tab and after a restart, until you disconnect it in Settings";
  it("names the week where the browser forgets, and the home screen on an iPhone", () => {
    for (const name of IN_A_BROWSER) expect(says(name), name).toBe(`${EVERYWHERE} or it goes unused too long, which in this browser is about a week. On the home screen, Docsworth stays connected for longer.`);
    expect(says("macSafari")).toBe(`${EVERYWHERE} or it goes unused too long, which in this browser is about a week.`);
  });
  it("names neither elsewhere, nor in the home screen's app", () => {
    expect([says("macChrome"), says("android"), says("android", true, true), says("macSafari", true, true)]).toEqual(Array(4).fill(`${EVERYWHERE} or it goes unused too long.`));
    for (const name of ON_THE_HOME_SCREEN) expect(says(name), name).toBe("this app stays connected until you disconnect it in Settings or it goes unused too long.");
  });
  it("promises a local server's connection for good, but where the browser forgets it: the server never ends one", () => {
    expect(says("macChrome", false)).toBe(`${EVERYWHERE}.`);
    expect(says("macSafari", false)).toBe(`${EVERYWHERE} or it goes unused too long, which in this browser is about a week.`);
  });
});

describe("an invite opened (R14)", () => {
  /** The invite's screen, as the app shows it from an address with an invite; what was claimed of the server. */
  async function opened(...answers: Claimed[]) {
    const claims: string[] = [];
    const tab = booter({
      tab: memoryStorage(), browser: memoryStorage(), location: { hash: `#i=${CODE}`, origin: ORIGIN, pathname: "/", search: "" }, history: { replaceState: () => {} },
      show: (view) => render(view, root), mode: async () => "team", claimInvite: async (code) => (claims.push(code), answers.shift() ?? { ok: false, why: "used" }),
    });
    await tab.start();
    return claims;
  }

  it.each(IN_A_BROWSER)("in %s, offers the home screen first: copies the invite unused, and says what to do with it", async (name) => {
    const copied: string[] = [];
    be(name, { clipboard: async (t) => void copied.push(t) });
    const claims = await opened();
    expect(text()).toContain("Connect to docs.example.com.");
    expect([...root.querySelectorAll("h2")].map((h) => h.textContent)).toEqual(["On the home screen", "In this browser"]);
    // The steps come with the copy: before it there's nothing to paste.
    expect(root.querySelector("ol")).toBeNull();
    button("Copy the invite")!.click();
    await vi.waitFor(() => expect(root.querySelector("ol")).not.toBeNull());
    expect(copied).toEqual([`${ORIGIN}/#i=${CODE}`]);
    expect([...root.querySelectorAll("li")].map((l) => l.textContent)).toEqual([
      "Add this page to the home screen: in the browser's Share menu, choose Add to Home Screen (it may be under View More).",
      "Open Docsworth from the home screen.",
      "Paste the invite there, and press Connect.",
    ]);
    expect(text()).toContain(`No Add to Home Screen in that menu? Open ${ORIGIN} in Safari, and add it from there.`);
    expect(root.querySelector("input")).toBeNull();
    expect(claims).toEqual([]);
    // The other way is today's.
    button("Connect")!.click();
    await vi.waitFor(() => expect(text()).toContain("This invite was already used, or has expired"));
    expect(claims).toEqual([CODE]);
    expect(button("Copy the invite")).toBeUndefined(); // it's no use on the home screen either
  });

  it("never offers a spent invite for the home screen again, whatever the server says next", async () => {
    be("iphone");
    await opened({ ok: false, why: "used" }, { ok: false, why: "limited" });
    for (const said of ["This invite was already used", "Too many invite links"]) {
      button("Connect")!.click();
      await vi.waitFor(() => expect(text()).toContain(said));
      expect(button("Copy the invite"), said).toBeUndefined();
    }
  });

  it("still offers the home screen after a claim the server didn't take", async () => {
    be("iphone", { clipboard: async () => {} });
    await opened({ ok: false, why: "failed" });
    button("Connect")!.click();
    await vi.waitFor(() => expect(text()).toContain("The server didn't take the invite"));
    button("Copy the invite")!.click();
    await vi.waitFor(() => expect(text()).toContain("Copied. Copying it doesn't use it."));
  });

  it("shows the invite to copy by hand where the browser won't", async () => {
    for (const clipboard of [undefined, async () => Promise.reject(new Error("denied"))]) {
      be("iphone", { clipboard });
      await opened();
      button("Copy the invite")!.click();
      const field = await vi.waitFor(() => root.querySelector<HTMLInputElement>("input") ?? Promise.reject(new Error("no field yet")));
      expect([field.value, field.readOnly]).toEqual([`${ORIGIN}/#i=${CODE}`, true]);
      expect(root.querySelectorAll("li").length).toBe(3);
      render(null, root);
    }
  });

  it("shows today's one way everywhere else", async () => {
    for (const [name, installed] of [["macChrome", false], ["macSafari", false], ["android", false], ["android", true]] as const) {
      be(name, { installed });
      await opened();
      expect(text(), name).toContain("Connect this browser to docs.example.com.This invite is for you alone, and works once. Once connected, this browser stays connected");
      expect([...root.querySelectorAll("button")].map((b) => b.textContent), name).toEqual(["Connect"]);
      expect(root.querySelector("h2"), name).toBeNull();
      render(null, root);
    }
  });
});

describe("a team server's connect screen (R15)", () => {
  const show = (reason: NoTokenReason = "none", unrevoked = false) => void render(<NoToken team reason={reason} unrevoked={unrevoked} here={{ origin: ORIGIN }} />, root);
  const REVOKED = "It was revoked, or went unused too long. Ask this server's admin for a new invite";

  it("in the home screen's app asks for a paste, and never for a link to be opened there", () => {
    for (const name of ON_THE_HOME_SCREEN) {
      be(name);
      show();
      expect(text()).toContain("Connect this app to Docsworth.This server connects people by invite. Copy the invite link its admin sent you, without opening it, and paste it here.");
      expect(text()).toContain("Connected in the browser already? Its Settings can make you a link to paste here.");
      render(null, root);
      show("refused");
      expect(text()).toContain(`This app's token no longer works.${REVOKED}.`);
      expect(text()).not.toContain("this browser");
      render(null, root);
      show("none", true);
      expect(text()).toContain("A token this app no longer uses may still work wherever it was copied");
      expect(text()).not.toContain("this browser");
      render(null, root);
    }
  });

  it("in an iPhone's browser says the home screen first, then a paste here", () => {
    for (const name of IN_A_BROWSER) {
      be(name);
      show();
      const [home, here] = ["use Docsworth from the home screen: in the browser's Share menu, choose Add to Home Screen (it may be under View More), open Docsworth from there, and paste the invite link", "To use this browser instead, paste it here."].map((s) => text().indexOf(s));
      expect(home, name).toBeGreaterThan(0);
      expect(here, name).toBeGreaterThan(home!);
      render(null, root);
      show("refused");
      expect(text()).toContain(`This browser's token no longer works.${REVOKED}.`);
      render(null, root);
    }
  });

  it("is as it was on a computer and on Android", () => {
    for (const name of [...COMPUTERS, "android"] as Name[]) {
      be(name);
      show("refused");
      expect(text(), name).toContain(`This browser's token no longer works.${REVOKED}, then open it in this browser.This server connects people by invite. Open the invite link its admin sent you in this browser, or paste it here.Invite link`);
      render(null, root);
    }
  });

  it("sends another server's invite to a browser, not to this app", async () => {
    for (const [name, where] of [["iphoneHome", "the browser"], ["iphone", "this browser"], ["macChrome", "this browser"]] as const) {
      be(name);
      show();
      const input = root.querySelector<HTMLInputElement>("input")!;
      input.value = `https://other.example.com/#i=${CODE}`;
      input.dispatchEvent(new Event("input", { bubbles: true }));
      await tick();
      button("Connect")!.click();
      await vi.waitFor(() => expect(text(), name).toContain(`That invite is for https://other.example.com, not this server. Open the link itself in ${where}.`));
      render(null, root);
    }
  });
});

describe("Reload (R20)", () => {
  it("is offered only by a phone's or a tablet's installed app", () => {
    const offered = (name: Name, installed = false) => {
      be(name, { installed });
      render(<ReloadApp />, root);
      const there = Boolean(button("Reload"));
      render(<CouldntLoad what="The editor" />, root);
      expect(text()).toBe(`The editor couldn't load. Reload the page.${there ? "Reload" : ""}`);
      expect(Boolean(button("Reload"))).toBe(there);
      render(null, root);
      return there;
    };
    expect([offered("iphoneHome"), offered("ipadHome"), offered("android", true)]).toEqual([true, true, true]);
    expect([offered("iphone"), offered("ipad"), offered("android"), offered("macChrome", true), offered("macSafari", true), offered("macChrome")]).toEqual(Array(6).fill(false));
  });

  it("asks first while a change is unsent, on any screen, and stays put on a no", () => {
    be("iphoneHome");
    const asked: string[] = [];
    let answer = false;
    vi.stubGlobal("confirm", (q: string) => (asked.push(q), answer));
    let reloads = 0;
    render(<ReloadButton reload={() => void reloads++} />, root);
    button("Reload")!.click();
    expect([asked.length, reloads]).toEqual([0, 1]);
    sessionStorage.setItem("docsworth-draft:alpha:capture", "{}");
    button("Reload")!.click();
    expect([asked.length, reloads]).toEqual([1, 1]);
    expect(asked[0]).toContain("copy it first");
    answer = true;
    button("Reload")!.click();
    expect([asked.length, reloads]).toEqual([2, 2]);
    // And where the screen would ask, its draft not kept yet.
    sessionStorage.clear();
    setLeaveGuard(() => true);
    answer = false;
    button("Reload")!.click();
    setLeaveGuard(null);
    expect([asked.length, reloads]).toEqual([3, 2]);
  });
});

describe("coming back to the app", () => {
  let hidden = false;
  /** Leaves the app, and comes back to it. */
  const away = () => {
    for (hidden of [true, false]) document.dispatchEvent(new Event("visibilitychange"));
  };
  const settled = () => new Promise((r) => setTimeout(r, 20));
  /** Comes to `want`, however slow the machine, and goes no further. */
  const stays = async (now: () => unknown, want: unknown) => {
    await vi.waitFor(() => expect(now()).toEqual(want));
    await settled();
    expect(now()).toEqual(want);
  };
  /** The app with a session that `lives` says is there, or not; what it asked, and how often it reloaded. */
  function app(lives: () => boolean | undefined | Promise<boolean | undefined>, giveUp = 5000, again = [5, 5, 5]) {
    vi.spyOn(document, "visibilityState", "get").mockImplementation(() => (hidden ? "hidden" : "visible"));
    const did = { asked: 0, reloads: 0 };
    const client = { sessionLives: async () => (did.asked++, lives()) };
    const Screen = () => (useFreshSession(client, () => void did.reloads++, { giveUp, again }), (<input type="search" />));
    render(<Screen />, root);
    return did;
  }
  beforeEach(() => void (hidden = false));
  afterEach(() => {
    render(null, root);
    vi.restoreAllMocks();
    setLeaveGuard(null);
    sessionStorage.clear();
    document.body.inert = false;
  });

  it("reloads at once where the server no longer has its session, before anything is typed that couldn't be sent", async () => {
    const did = app(() => false);
    await settled();
    expect(did).toEqual({ asked: 0, reloads: 0 }); // nobody left yet
    away();
    await settled();
    expect(did).toEqual({ asked: 1, reloads: 1 });
    expect(document.body.inert).toBe(true); // nothing more goes in a page on its way out
  });

  it("stays as it is where the session is still there, however often someone comes back", async () => {
    const did = app(() => true);
    away();
    await settled();
    away();
    await settled();
    expect(did).toEqual({ asked: 2, reloads: 0 });
    expect(document.body.inert).toBeFalsy();
  });

  it("asks nothing as it's left", async () => {
    const did = app(() => false);
    hidden = true;
    document.dispatchEvent(new Event("visibilitychange"));
    await settled();
    expect(did).toEqual({ asked: 0, reloads: 0 });
  });

  it.each<[string, () => void]>([
    ["a kept draft", () => sessionStorage.setItem("docsworth-draft:alpha:capture", "{}")],
    ["a screen that asks before it's left", () => setLeaveGuard(() => true)],
    ["words in a field, left since", () => {
      const field = root.querySelector("input")!;
      field.value = "half a thought";
      field.dispatchEvent(new Event("input", { bubbles: true }));
      field.blur();
    }],
  ])("never reloads over %s, typed before or while it asked", async (_what, type) => {
    const before = app(() => false);
    type();
    away();
    await settled();
    expect(before.reloads).toBe(0);
    render(null, root);
    sessionStorage.clear();
    setLeaveGuard(null);
    const during = app(async () => (type(), false));
    away();
    await settled();
    expect(during).toEqual({ asked: 1, reloads: 0 });
  });

  it("reloads over a field emptied again, or gone from the page, and one only ticked", async () => {
    const did = app(() => false);
    const field = root.querySelector("input")!;
    const type = (value: string, at = field) => {
      at.value = value;
      at.dispatchEvent(new Event("input", { bubbles: true }));
    };
    type("a word");
    type(" ");
    const tick = root.appendChild(Object.assign(document.createElement("input"), { type: "checkbox" }));
    tick.dispatchEvent(new Event("input", { bubbles: true }));
    away();
    await settled();
    expect(did.reloads).toBe(1);
    render(null, root);
    const next = app(() => false);
    const gone = root.appendChild(document.createElement("textarea"));
    gone.value = "a word";
    gone.dispatchEvent(new Event("input", { bubbles: true }));
    gone.remove();
    away();
    await settled();
    expect(next.reloads).toBe(1);
  });

  it("never reloads over words in one field for another typed in since, emptied or gone", async () => {
    const did = app(() => false);
    const type = (at: HTMLInputElement | HTMLTextAreaElement, value: string) => {
      at.value = value;
      at.dispatchEvent(new Event("input", { bubbles: true }));
    };
    const words = root.appendChild(document.createElement("textarea"));
    const find = root.querySelector("input")!;
    const closed = root.appendChild(document.createElement("input"));
    type(words, "half a thought");
    type(closed, "a page");
    closed.remove();
    type(find, "a page");
    type(find, "");
    away();
    await settled();
    expect(did).toEqual({ asked: 1, reloads: 0 });
    type(words, ""); // the control: those words were all that kept it
    away();
    await settled();
    expect(did).toEqual({ asked: 2, reloads: 1 });
  });

  it("asks again where it couldn't ask, as on a phone waking before its network, and not for ever", async () => {
    const answers = [undefined, undefined, false];
    const woke = app(() => answers.shift());
    away();
    await stays(() => woke, { asked: 3, reloads: 1 });
    render(null, root);
    document.body.inert = false;
    const offline = app(() => undefined);
    away();
    await stays(() => offline, { asked: 4, reloads: 0 });
  });

  it("waits before it asks again, for a network that isn't up yet", async () => {
    vi.useFakeTimers();
    try {
      const did = app(() => undefined, 5000, [1000, 2000]);
      away();
      for (const [ms, asked] of [[999, 1], [1, 2], [1999, 2], [1, 3], [60_000, 3]] as const) {
        await vi.advanceTimersByTimeAsync(ms);
        expect(did.asked).toBe(asked);
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it("asks again where a question is never answered, as one sent as the network went", async () => {
    const hung = app(() => new Promise(() => {}), 5);
    away();
    await stays(() => hung, { asked: 4, reloads: 0 });
  });

  it("takes nothing more in an open dialog either, which the page's own inertness doesn't reach", async () => {
    const did = app(() => false);
    const box = root.appendChild(document.createElement("dialog"));
    box.showModal();
    away();
    await stays(() => did.reloads, 1);
    expect(box.inert).toBe(true);
  });

  it("stops asking again once it's left, or its screen has gone", async () => {
    const left = app(() => undefined);
    away();
    hidden = true;
    await settled();
    expect(left.asked).toBe(1);
    hidden = false;
    away(); // and the next return asks for itself
    await stays(() => left.asked, 5);
    render(null, root);
    const twice = app(() => undefined);
    away();
    away(); // the second return asks from here on, and the first no more
    await stays(() => twice.asked, 5);
    render(null, root);
    const gone = app(() => (render(null, root), undefined));
    away();
    await settled();
    expect(gone.asked).toBe(1);
  });

  it("asks at each return, though an earlier one is still unanswered, and reloads once", async () => {
    const answers: ((lives: boolean) => void)[] = [];
    const did = app(() => new Promise<boolean>((r) => answers.push(r)));
    away(); // as the phone wakes, its network not up yet
    away();
    await settled();
    expect(did).toEqual({ asked: 2, reloads: 0 });
    answers[1]!(false);
    await settled();
    expect(did.reloads).toBe(1);
    answers[0]!(false);
    await settled();
    expect(did.reloads).toBe(1);
  });

  it("does nothing once the screen has gone", async () => {
    const did = app(async () => (render(null, root), false));
    away();
    await settled();
    expect(did).toEqual({ asked: 1, reloads: 0 });
    away();
    await settled();
    expect(did.asked).toBe(1);
  });
});
