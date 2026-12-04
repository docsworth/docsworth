import { DocsworthClient } from "@docsworth/ui";
import type { ComponentChild } from "preact";
import { App, Connecting, type NoTokenReason } from "./app.js";
import { claimCode, forgetSession, keepSession, keepToken, keptSession, keptToken, takeCode, takeToken } from "./auth.js";

// How a tab starts: with the code in the link serve opened, the token in the printed link,
// the token it kept, or the connect screen. main.tsx wires it to the page; tests give it
// their own storage, location, history and screen.

export interface BootDeps {
  storage: Storage;
  location: Pick<Location, "hash" | "origin" | "pathname" | "search">;
  history: Pick<History, "replaceState">;
  /** Puts a view on the page. */
  show: (view: ComponentChild) => void;
  claim?: (code: string) => Promise<string | null>;
}

export function booter(d: BootDeps) {
  const claim = d.claim ?? claimCode;
  let mounts = 0;

  /**
   * Starts the app with a token, kept for this tab, or shows the connect screen. Each boot
   * remounts the whole app (a new key), so nothing shown under an earlier token stays.
   */
  function boot(token: string | null, reason?: NoTokenReason): void {
    if (token) keepToken(d.storage, token);
    const client = token
      ? new DocsworthClient({
          url: d.location.origin,
          token,
          name: "docsworth-web",
          session: keptSession(d.storage),
          onSession: (id) => keepSession(d.storage, id),
          // The session ended after it answered: the reload that follows starts a new one.
          onSessionLost: () => forgetSession(d.storage),
        })
      : null;
    d.show(<App key={++mounts} client={client} reason={reason} onToken={pasted} />);
  }

  /** A token pasted into the connect screen: a new session, as a reloaded tab would start. */
  function pasted(token: string): void {
    forgetSession(d.storage);
    boot(token);
  }

  async function start(): Promise<void> {
    // The link serve opened: its single-use code leaves the address bar first, then is traded
    // for the token. If that fails, a token this tab already kept still works; only without
    // one is the link reported as expired.
    const code = takeCode(d.location, d.history);
    if (code) {
      d.show(<Connecting />);
      const token = (await claim(code).catch(() => null)) ?? keptToken(d.storage);
      return boot(token, token ? undefined : "expired");
    }
    boot(takeToken(d.location, d.storage, d.history));
  }

  return { start, boot, pasted };
}

/** Storage held in memory, for a tab whose browser blocks session storage: it works until it's reloaded. */
export function memoryStorage(): Storage {
  const m = new Map<string, string>();
  return {
    getItem: (k: string) => m.get(k) ?? null,
    setItem: (k: string, v: string) => void m.set(k, String(v)),
    removeItem: (k: string) => void m.delete(k),
    clear: () => m.clear(),
    key: (i: number) => [...m.keys()][i] ?? null,
    get length() {
      return m.size;
    },
  };
}

/**
 * This tab's session storage, or memory where the browser blocks it: with site data blocked,
 * even reading `sessionStorage` throws.
 */
export function tabStorage(get: () => Storage): Storage {
  try {
    const s = get();
    s.getItem("docsworth-token");
    return s;
  } catch {
    return memoryStorage();
  }
}
