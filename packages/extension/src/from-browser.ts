import { EXTENSION_ASK, isBrowserToken } from "@docsworth/ui/link";
import { PROOF_TIMEOUT_MS, prove } from "./prove.js";

// Connect, in an extension that keeps no token, asks the browser first: the web app on the
// extension's server, in this browser, may already be connected (connect once keeps its token
// in local storage on the server's origin). This opens that app at `<server>/#extension` in a
// background tab, which sends the token it keeps, or null, to this extension's fixed id
// (externally_connectable; the app's side is packages/web's sendToExtension). The page that
// clicked Connect listens only while it waits, never replies, and takes a message only from the
// tab it opened, in its top frame, at exactly the server's origin, in exactly its shape. A token
// is kept only once the server proves it holds the same one. The worker never listens, so it
// never sees the token.

/** The part of `chrome.runtime.onMessageExternal` this uses: its listener never replies. */
export type ExternalListener = (msg: unknown, sender: chrome.runtime.MessageSender) => void;

export interface FromBrowserDeps {
  /** The extension's server, `http://127.0.0.1:<port>` (serverOrigin's form). */
  server: string;
  fetch: typeof fetch;
  tabs: {
    create(props: { url: string; active: boolean; windowId?: number }): Promise<{ id?: number }>;
    remove(tabId: number): Promise<void>;
  };
  external: { addListener(l: ExternalListener): void; removeListener(l: ExternalListener): void };
  /**
   * The page that clicked Connect, for its `pagehide`: a page closed or reloaded mid-wait never
   * reaches the cleanup below, so the tab is closed then. (Chrome still sends that call.)
   */
  page?: Pick<Window, "addEventListener" | "removeEventListener">;
  /** The window to open the tab in: the panel's. The options page's is the current one. */
  windowId?: number;
  /** How long the opened app has to answer. */
  timeoutMs?: number;
  /** How long serve has to answer the check that it's running. */
  checkMs?: number;
}

/** "unreachable": nothing answers at the server. A token: the browser's, proved. null: anything else. */
export type FromBrowser = "unreachable" | string | null;

export const HANDOFF_TIMEOUT_MS = 10_000;

/**
 * The browser's token, proved, or why not. Never throws: whatever goes wrong on the way is
 * null, and Connect goes on to serve's dialog. An abort, at any step, ends it with null: the
 * listener goes, and the tab, even one that `create` returns after the abort, is closed.
 */
export async function tokenFromBrowser(d: FromBrowserDeps, signal: AbortSignal): Promise<FromBrowser> {
  try {
    if (signal.aborted) return null;
    const app = await appServed(d, signal);
    if (app === "unreachable") return signal.aborted ? null : "unreachable";
    if (!app || signal.aborted) return null; // no web app there (one run from source): the dialog, at once
    const token = await received(d, signal);
    if (token === null || signal.aborted) return null;
    const proof = await prove(d.server, token, d.fetch);
    return proof === "ok" && !signal.aborted ? token : null;
  } catch {
    return null;
  }
}

/**
 * Whether serve serves the web app: a 200 to `HEAD /`, within `checkMs`. Any other answer (a
 * serve with no web app built answers 404) means there's no app to ask; no answer, unreachable.
 */
async function appServed(d: FromBrowserDeps, signal: AbortSignal): Promise<boolean | "unreachable"> {
  try {
    const res = await d.fetch(new URL("/", d.server), { method: "HEAD", signal: AbortSignal.any([signal, AbortSignal.timeout(d.checkMs ?? PROOF_TIMEOUT_MS)]) });
    return res.status === 200;
  } catch {
    return "unreachable";
  }
}

/** Opens the app in a background tab and waits for that tab's message: its token, or null. */
async function received(d: FromBrowserDeps, signal: AbortSignal): Promise<string | null> {
  let tabId: number | undefined;
  /** Messages that came before `create` gave the tab's id: checked against it once it has. */
  const early: [unknown, chrome.runtime.MessageSender][] = [];
  let settle!: (token: string | null) => void;
  const got = new Promise<string | null>((resolve) => (settle = resolve));
  const take = (msg: unknown, sender: chrome.runtime.MessageSender) => {
    if (sender.tab?.id !== tabId || sender.frameId !== 0) return; // only the tab it opened, its top frame
    if (sender.origin !== d.server) return; // only the app at the server's own origin
    if (!isBrowserToken(msg)) return; // only exactly the message
    settle(msg.token);
  };
  const listener: ExternalListener = (msg, sender) => {
    if (tabId === undefined) early.push([msg, sender]);
    else take(msg, sender);
  };
  const abort = () => settle(null);
  let leave: (() => void) | null = null;
  signal.addEventListener("abort", abort);
  const timer = setTimeout(() => settle(null), d.timeoutMs ?? HANDOFF_TIMEOUT_MS);
  d.external.addListener(listener);
  try {
    const url = new URL(`/${EXTENSION_ASK}`, d.server).href;
    const tab = await d.tabs.create({ url, active: false, ...(d.windowId !== undefined ? { windowId: d.windowId } : {}) });
    if (tab.id === undefined) return null;
    tabId = tab.id;
    const opened = tabId;
    leave = () => void d.tabs.remove(opened).catch(() => undefined);
    d.page?.addEventListener("pagehide", leave);
    for (const [msg, sender] of early.splice(0)) take(msg, sender);
    return await got;
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", abort);
    if (leave) d.page?.removeEventListener("pagehide", leave);
    d.external.removeListener(listener);
    // Closed whatever happened; one the person already closed is no error.
    const opened = tabId;
    if (opened !== undefined) await (async () => d.tabs.remove(opened))().catch(() => undefined);
  }
}
