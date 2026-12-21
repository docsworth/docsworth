import { DOCSWORTH_EXTENSION_ID } from "@docsworth/ui/link";
import { render, type VNode } from "preact";
import { afterEach, describe, expect, it } from "vitest";
import { DOCSWORTH_EXTENSION_ID as CORE_ID } from "../../../src/core/serve/auth.js";
import { App, ConnectingExtension } from "../src/app.js";
import { sendToExtension, takeExtensionAsk } from "../src/auth.js";
import { booter, memoryStorage } from "../src/boot.js";

// The web app's side of the hand-off (extension-from-browser spec, R2): a tab the extension
// opened at exactly `#extension` sends the browser's token, or null, to the extension's fixed
// id, once, takes the fragment out of the address bar, and mounts no client. No other tab
// calls chrome.runtime. The extension's side is packages/extension's from-browser.test.ts, and
// the two together in a real Chrome are chrome.e2e.test.ts.

const ORIGIN = "http://127.0.0.1:4747";
const KEPT = "k".repeat(43);
const OTHER = "o".repeat(43);

function tab(hash: string, browserHolds: string | null) {
  const browser = memoryStorage();
  if (browserHolds) browser.setItem("docsworth-token", browserHolds);
  const steps: string[] = [];
  const sent: (string | null)[] = [];
  const shown: VNode[] = [];
  const t = booter({
    tab: memoryStorage(),
    browser,
    location: { hash, origin: ORIGIN, pathname: "/", search: "" },
    history: { replaceState: (_s: unknown, _t: string, url: string) => void steps.push(`strip ${url}`) },
    show: (view) => void shown.push(view as VNode),
    toExtension: (token) => void sent.push(token),
  });
  return { t, browser, steps, sent, shown };
}

describe("a tab the extension opened (#extension)", () => {
  it("sends the token the browser keeps, once, with the fragment already out of the address bar, and mounts no client", async () => {
    const { t, steps, sent, shown } = tab("#extension", KEPT);
    await t.start();
    expect(steps).toEqual([`strip ${ORIGIN}/`]);
    expect(sent).toEqual([KEPT]);
    expect(shown.map((v) => v.type)).toEqual([ConnectingExtension]);
  });

  it("sends null when the browser keeps no token, so the extension goes on to its dialog at once", async () => {
    const { t, sent, shown } = tab("#extension", null);
    await t.start();
    expect(sent).toEqual([null]);
    expect(shown.map((v) => v.type)).toEqual([ConnectingExtension]);
  });

  it("doesn't follow the browser afterwards: another tab's token mounts nothing here", async () => {
    const { t, browser, sent, shown } = tab("#extension", null);
    await t.start();
    browser.setItem("docsworth-token", OTHER);
    t.follow();
    expect(shown.map((v) => v.type)).toEqual([ConnectingExtension]);
    expect(sent).toEqual([null]);
  });

  for (const hash of ["", "#t=" + KEPT, "#extension2", "#Extension", "#extension?x", "#extension&t=1", "#/extension"])
    it(`sends nothing from a tab at ${JSON.stringify(hash)}`, async () => {
      const { t, sent, shown } = tab(hash, KEPT);
      await t.start();
      expect(sent).toEqual([]);
      expect(shown.at(-1)!.type).toBe(App);
    });

  it("takes only exactly #extension out of the address bar", () => {
    const steps: string[] = [];
    const history = { replaceState: (_s: unknown, _t: string, url: string) => void steps.push(url) };
    expect(takeExtensionAsk({ hash: "#extension", origin: ORIGIN, pathname: "/r/acme/", search: "" }, history)).toBe(true);
    expect(takeExtensionAsk({ hash: "#extensions", origin: ORIGIN, pathname: "/", search: "" }, history)).toBe(false);
    expect(steps).toEqual([`${ORIGIN}/r/acme/`]);
  });
});

describe("sending to the extension", () => {
  it("sends only to the Docsworth extension's id, core's, exactly the message, and reads lastError", () => {
    expect(DOCSWORTH_EXTENSION_ID).toBe(CORE_ID);
    const calls: [string, unknown][] = [];
    let readError = 0;
    const runtime = {
      sendMessage: (id: string, msg: unknown, reply: () => void) => {
        calls.push([id, msg]);
        reply();
      },
      get lastError() {
        readError++;
        return undefined;
      },
    };
    sendToExtension(KEPT, runtime);
    sendToExtension(null, runtime);
    expect(calls).toEqual([
      [CORE_ID, { kind: "docsworth-browser-token", token: KEPT }],
      [CORE_ID, { kind: "docsworth-browser-token", token: null }],
    ]);
    expect(readError).toBe(2);
  });

  it("never sends a person's token (team mode's): null in its place, so a hand-off is only ever local mode's", () => {
    const PERSON = `dwp_${"i".repeat(12)}_${"s".repeat(43)}`;
    const calls: unknown[] = [];
    sendToExtension(PERSON, { sendMessage: (_id: string, msg: unknown) => void calls.push(msg) });
    expect(calls).toEqual([{ kind: "docsworth-browser-token", token: null }]);
  });

  it("does nothing where Chrome exposes no extension to the page, and never throws", () => {
    expect(() => sendToExtension(KEPT, undefined)).not.toThrow();
    expect(() => sendToExtension(KEPT, {})).not.toThrow();
    const throwing = {
      sendMessage: () => {
        throw new Error("Invalid extension id");
      },
    };
    expect(() => sendToExtension(KEPT, throwing)).not.toThrow();
  });
});

describe("the tab's own words", () => {
  let container: HTMLElement | null = null;
  afterEach(() => {
    if (container) render(null, container);
    container?.remove();
  });

  it("says what the tab is for, with a link to the app and nothing else", () => {
    container = document.createElement("div");
    document.body.appendChild(container);
    render(<ConnectingExtension />, container);
    expect(container.textContent).toContain("This tab is connecting the Docsworth extension. You can close it.");
    expect([...container.querySelectorAll("a")].map((a) => a.getAttribute("href"))).toEqual(["/"]);
  });
});
