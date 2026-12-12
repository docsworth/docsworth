// The token and session handoff. A tab gets the token one of three ways, and keeps it in
// sessionStorage (this tab only):
// - the link `docsworth serve` prints, with the token in its fragment (#t=…), which the
//   browser never sends to a server;
// - the single-use code (#c=…) in the link serve opens itself, traded for the token at
//   POST /connect, so nothing reusable reaches the browser's history;
// - a link or token pasted into the connect screen, which navigates nowhere.
// A fragment is taken out of the address bar as soon as it is read.

import { forgetDrafts } from "@docsworth/ui/drafts";
import { parsePairing, serverOrigin } from "@docsworth/ui/link";

const TOKEN = "docsworth-token";
const SESSION = "docsworth-session";
const CODE = /^#c=([A-Za-z0-9_-]{22})$/;

function read(storage: Storage, key: string): string | null {
  try {
    return storage.getItem(key);
  } catch {
    return null; // storage blocked: the tab works until it is reloaded
  }
}

function write(storage: Storage, key: string, value: string | null): void {
  try {
    if (value === null) storage.removeItem(key);
    else storage.setItem(key, value);
  } catch {
    /* storage blocked */
  }
}

type Here = Pick<Location, "hash" | "origin" | "pathname" | "search">;

/**
 * Takes the fragment out of the address bar. The URL is absolute and this tab's own: a path
 * alone that starts with `//` (serve answers `//evil.example/x` with the app) would name
 * another host, which replaceState refuses.
 */
function clearFragment(loc: Here, history: Pick<History, "replaceState">): void {
  history.replaceState(null, "", `${loc.origin}${loc.pathname}${loc.search}`);
}

/**
 * Keeps a token for this tab. A new token means a new server, or a rotated token: its sessions are
 * new too, and the drafts kept under the old one go (another server's pages, or another person's).
 */
export function keepToken(storage: Storage, token: string): void {
  if (read(storage, TOKEN) !== token) {
    write(storage, SESSION, null);
    forgetDrafts(storage);
  }
  write(storage, TOKEN, token);
}

/** The token from the URL fragment (then cleared from it), or the one this tab kept. */
export function takeToken(loc: Here, storage: Storage, history: Pick<History, "replaceState">): string | null {
  const m = /^#t=([A-Za-z0-9_-]{43})$/.exec(loc.hash);
  if (m) {
    keepToken(storage, m[1]!);
    clearFragment(loc, history);
    return m[1]!;
  }
  return read(storage, TOKEN);
}

/** The token this tab kept, if any. */
export const keptToken = (storage: Storage) => read(storage, TOKEN);

/** The single-use code from the URL fragment (then cleared from it), or null. */
export function takeCode(loc: Here, history: Pick<History, "replaceState">): string | null {
  const m = CODE.exec(loc.hash);
  if (!m) return null;
  clearFragment(loc, history);
  return m[1]!;
}

/**
 * Trades a single-use code for the token, or null. The request keeps fetch's default mode,
 * "cors", on purpose: under this page's `Referrer-Policy: no-referrer`, other modes send
 * `Origin: null`, and /connect lets in only a request naming this server as its Origin.
 */
export async function claimCode(code: string, fetchFn: typeof fetch = fetch): Promise<string | null> {
  try {
    const res = await fetchFn("/connect", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ code }) });
    if (!res.ok) return null;
    const body = (await res.json()) as { token?: unknown };
    return typeof body.token === "string" && /^[A-Za-z0-9_-]{43}$/.test(body.token) ? body.token : null;
  } catch {
    return null;
  }
}

export type Pasted = { kind: "here"; token: string } | { kind: "elsewhere"; server: string };

/**
 * What a pasted link, printed line or token means for this tab: a token for this server, the
 * address of another server on this computer (never with its token: the app doesn't
 * navigate with one), or null for anything else.
 */
export function pastedToken(input: string, here: Pick<Location, "origin">): Pasted | null {
  const p = parsePairing(input);
  if (!p) return null;
  if (p.server === undefined || p.server === serverOrigin(here.origin)) return { kind: "here", token: p.token };
  return { kind: "elsewhere", server: p.server };
}

export const keptSession = (storage: Storage) => read(storage, SESSION);
export const keepSession = (storage: Storage, id: string) => write(storage, SESSION, id);
export const forgetSession = (storage: Storage) => write(storage, SESSION, null);

/**
 * Opening the printed link (or a link serve opened) in a tab already showing the app changes
 * only the fragment, which doesn't reload the page: reload so the token or code is taken.
 */
export function reloadOnNewToken(target: Pick<Window, "addEventListener"> & { location: Pick<Location, "hash" | "reload"> }): void {
  target.addEventListener("hashchange", () => {
    if (/^#[tc]=/.test(target.location.hash)) target.location.reload();
  });
}
