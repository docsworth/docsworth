// The token and session handoff. The browser keeps the token (local storage, on the server's
// origin), so every tab, and the browser after a restart, starts connected until the person
// disconnects it in Settings (the owner's choice, 2026-12-13). Each tab keeps its own MCP
// sessions and drafts, and the token as a marker of what they belong to (session storage, this
// tab only), so taint stays per tab and page text never outlives the tab. A tab gets a token:
// - from the link `docsworth serve` prints, with the token in its fragment (#t=…), which the
//   browser never sends to a server;
// - from the single-use code (#c=…) in the link serve opens itself, traded for the token at
//   POST /connect, so nothing reusable reaches the browser's history;
// - from Connect, or a link or token pasted into the connect screen, which navigate nowhere;
// - from the browser, where another tab, or this one before, kept it;
// - in team mode, from an invite (#i=…), claimed at POST /invite/claim only when the person
//   clicks Connect, so a mail scanner that runs the page's script doesn't use it up.
// A tab the extension opened at `#extension` uses none: it sends the browser's serve token (or
// null) to the Docsworth extension, once, and opens no session (sendToExtension).
// A token the tab got itself is published to the browser; one it read from the browser is only
// adopted, never written back, so a tab acting on a late storage event can't put back a token
// another tab removed. A fragment is taken out of the address bar as soon as it is read.

import { forgetPiles } from "@docsworth/ui";
import { forgetDrafts } from "@docsworth/ui/drafts";
import { type BrowserToken, DOCSWORTH_EXTENSION_ID, EXTENSION_ASK, isPersonalToken, parseInvite, parsePairing, PERSONAL_TOKEN_RE, SERVE_TOKEN_RE, serverOrigin } from "@docsworth/ui/link";

const TOKEN = "docsworth-token";
const SESSION = "docsworth-session";
const CODE = /^#c=([A-Za-z0-9_-]{22})$/;
const INVITE = /^#i=([A-Za-z0-9_-]{22})$/;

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

/** Every repo's kept session (`docsworth-session`, `docsworth-session:<repo>`): a new token ends them all. */
function forgetSessions(storage: Storage): void {
  write(storage, SESSION, null); // by name, so a storage that can't be listed still loses it
  try {
    const keys: string[] = [];
    for (let i = 0; i < storage.length; i++) {
      const k = storage.key(i);
      if (k?.startsWith(`${SESSION}:`)) keys.push(k);
    }
    for (const k of keys) storage.removeItem(k);
  } catch {
    /* storage blocked: nothing was kept */
  }
}

/** Forgets this tab's sessions and drafts, and the pages it was going through: a Disconnect, or a new token. */
export function forgetTab(tab: Storage): void {
  forgetSessions(tab);
  forgetDrafts(tab);
  forgetPiles(tab);
}

/**
 * Marks this tab as using `token`. A new token means a new server, or a rotated token: its
 * sessions are new too, and the drafts kept under the old one go (another server's pages, or
 * another person's). The same token keeps both, so a tab that gets its token back resumes its
 * session. One token serves every repo of the login service, so moving between them keeps both.
 */
export function adopt(tab: Storage, token: string): void {
  if (read(tab, TOKEN) !== token) forgetTab(tab);
  write(tab, TOKEN, token);
}

const DISCONNECTED = "docsworth-disconnected";

/** Whether someone disconnected this browser, and nothing has connected it since. */
export const wasDisconnected = (browser: Storage) => read(browser, DISCONNECTED) !== null;

/** A token this tab got itself: marked here, and kept in the browser for every tab. */
export function publish(tab: Storage, browser: Storage, token: string): void {
  adopt(tab, token);
  write(browser, TOKEN, token);
  write(browser, DISCONNECTED, null);
}

/** Takes the token out of the browser, marked as disconnected first: whoever finds it gone finds why. */
function forgetToken(browser: Storage): void {
  write(browser, DISCONNECTED, "1");
  write(browser, TOKEN, null);
}

/**
 * Forgets the token in the browser and in this tab. The tab's marker goes too, so a draft an
 * unmounting screen writes afterwards is forgotten at the next connect, whatever its token.
 */
export function disconnect(tab: Storage, browser: Storage): void {
  forgetToken(browser);
  write(tab, TOKEN, null);
}

/**
 * Forgets revoked tokens in the browser, only while it still holds one of them: another tab may
 * have connected again while the revoke was on its way.
 */
export function forgetRevoked(browser: Storage, tokens: readonly string[]): void {
  const held = read(browser, TOKEN);
  if (held === null || tokens.includes(held)) forgetToken(browser);
}

const DISPLACED = "docsworth-displaced";

/**
 * The person's tokens an invite claimed in this browser has replaced (team mode), kept until a
 * Disconnect revokes them: tabs still on one keep their sessions and drafts until they reload,
 * and no token this browser held is left working unseen.
 */
export function displaced(browser: Storage): string[] {
  try {
    const list = JSON.parse(read(browser, DISPLACED) ?? "[]") as unknown;
    return Array.isArray(list) ? list.filter((t): t is string => typeof t === "string" && isPersonalToken(t)) : [];
  } catch {
    return [];
  }
}

/** Adds a person's token an invite replaced to the browser's list; a local server's is never kept. */
export function displace(browser: Storage, token: string): void {
  if (!isPersonalToken(token)) return;
  const list = displaced(browser);
  if (!list.includes(token)) write(browser, DISPLACED, JSON.stringify([...list, token]));
}

/** Takes revoked tokens off the browser's list of displaced ones; the rest stay for the next Disconnect. */
export function undisplace(browser: Storage, revoked: readonly string[]): void {
  const left = displaced(browser).filter((t) => !revoked.includes(t));
  write(browser, DISPLACED, left.length ? JSON.stringify(left) : null);
}

/** Forgets this tab's marker: it's on no token now. */
export const unmark = (tab: Storage) => write(tab, TOKEN, null);

/** The token the browser keeps, if any. Never this tab's marker: a tab starts from the browser. */
export const browserToken = (browser: Storage) => read(browser, TOKEN);

/** The storage key the browser keeps the token under, for the `storage` event. */
export const TOKEN_KEY = TOKEN;

/** The keys that change only why a connect screen shows: the mark, and the tokens still to revoke. */
export const REASON_KEYS: readonly string[] = [DISCONNECTED, DISPLACED];

/** The token from the URL fragment (then cleared from it), or null. */
export function takeToken(loc: Here, history: Pick<History, "replaceState">): string | null {
  const m = /^#t=([A-Za-z0-9_-]{43})$/.exec(loc.hash);
  if (!m) return null;
  clearFragment(loc, history);
  return m[1]!;
}

/** The single-use code from the URL fragment (then cleared from it), or null. */
export function takeCode(loc: Here, history: Pick<History, "replaceState">): string | null {
  const m = CODE.exec(loc.hash);
  if (!m) return null;
  clearFragment(loc, history);
  return m[1]!;
}

/** The invite's code from the URL fragment (then cleared from it), or null. */
export function takeInvite(loc: Here, history: Pick<History, "replaceState">): string | null {
  const m = INVITE.exec(loc.hash);
  if (!m) return null;
  clearFragment(loc, history);
  return m[1]!;
}

/** Which connect screen a tab without a token shows: the server's mode, local when it doesn't say. */
export type Mode = "team" | "local";

/** `GET /mode`: "team" only when the server says so; anything else (an error, no answer) is local, as before. */
export async function readMode(fetchFn: typeof fetch = fetch): Promise<Mode> {
  try {
    const res = await fetchFn("/mode", { headers: { accept: "application/json" } });
    const body = res.ok ? ((await res.json()) as { mode?: unknown }) : null;
    return body?.mode === "team" ? "team" : "local";
  } catch {
    return "local";
  }
}

/** A claimed invite: the person's token and login (null for a guest, who has none), or why not. */
export type Claimed = { ok: true; token: string; login: string | null } | { ok: false; why: "used" | "limited" | "failed" };

/**
 * Claims an invite for this browser (`POST /invite/claim`, as `client: "web"`). As claimCode, the
 * request keeps fetch's default mode, so it names this page's origin, the team origin, which the
 * claim requires. A code is single-use: a second claim of it is "used", as an expired one is.
 */
export async function claimInvite(code: string, label: string, fetchFn: typeof fetch = fetch): Promise<Claimed> {
  try {
    const res = await fetchFn("/invite/claim", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ code, client: "web", label }) });
    if (res.status === 404) return { ok: false, why: "used" };
    if (res.status === 429) return { ok: false, why: "limited" };
    if (!res.ok) return { ok: false, why: "failed" };
    const body = (await res.json()) as { token?: unknown; login?: unknown; guest?: unknown };
    const guest = body.login === null && typeof body.guest === "string";
    if (typeof body.token !== "string" || !PERSONAL_TOKEN_RE.test(body.token) || (typeof body.login !== "string" && !guest)) return { ok: false, why: "failed" };
    return { ok: true, token: body.token, login: guest ? null : (body.login as string) };
  } catch {
    return { ok: false, why: "failed" };
  }
}

/** How long Disconnect waits for the server to revoke a token: it holds the browser's token lock meanwhile. */
const REVOKE_TIMEOUT_MS = 10_000;

/**
 * Revokes a person's token on its team server (`POST /me/revoke`): the app's Disconnect. True
 * once the server no longer takes it: revoked now, or already (a 401); false when the server
 * couldn't be told, or didn't answer within `timeoutMs`. Only a person's token is ever sent: a
 * local server's is never revoked here.
 */
export async function revokeToken(token: string, fetchFn: typeof fetch = fetch, timeoutMs = REVOKE_TIMEOUT_MS): Promise<boolean> {
  if (!isPersonalToken(token)) return false;
  try {
    const res = await fetchFn("/me/revoke", { method: "POST", headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(timeoutMs) });
    return res.ok || res.status === 401;
  } catch {
    return false;
  }
}

/** Where the app runs: the system, and whether from an icon of its own, as an installed app. */
export interface Place {
  system: "ios" | "android" | "computer";
  installed: boolean;
}

type Named = { userAgent: string; maxTouchPoints?: number; standalone?: boolean };

/** An iPad calls itself a Mac, and no Mac has a touch screen. `standalone` is an iPhone's own word for installed. */
export function runningIn(nav: Named | undefined = globalThis.navigator, installed = globalThis.matchMedia?.("(display-mode: standalone)").matches ?? false): Place {
  const ua = nav?.userAgent ?? "";
  const ios = /iPhone|iPad|iPod/.test(ua) || (/Macintosh/.test(ua) && (nav?.maxTouchPoints ?? 0) > 1);
  return { system: ios ? "ios" : /Android/.test(ua) ? "android" : "computer", installed: installed || nav?.standalone === true };
}

/**
 * On the home screen of an iPhone or iPad: an app whose storage is apart from the browser's, and which a
 * tapped link never opens. (Chrome's on Android shares Chrome's storage, and opens its links.)
 */
export const onHomeScreen = (at: Place): boolean => at.system === "ios" && at.installed;

/**
 * Whether the page reaches under an iPhone's home bar: from the home screen, on one with no button below its
 * screen. Every iPhone with a button is 16:9, and none without is, zoomed (Settings' Larger Text) or not.
 * (Every iPad counts as having the bar; for one with a button that's a little space lost.) The bar's own
 * height can't be asked for: `env(safe-area-inset-bottom)` is 0, unless the page takes the camera's side too
 * when the phone is on its side.
 */
export function overHomeBar(at: Place, { width, height }: { width: number; height: number } = globalThis.screen): boolean {
  return onHomeScreen(at) && Math.abs(Math.max(width, height) / Math.min(width, height) - 16 / 9) > 0.02;
}

/**
 * Whether the browser forgets what a site keeps after seven days of use without that site: WebKit does, so
 * Safari, and every browser on an iPhone or iPad. An app on the home screen is let off.
 */
export function forgetsUnused(at: Place, ua = globalThis.navigator?.userAgent ?? ""): boolean {
  return !at.installed && (at.system === "ios" || browserLabel(ua, at).startsWith("Safari"));
}

/**
 * Asks for what an installed app keeps, its token first, to outlast the device running short of room. Only
 * there: from a tab, Firefox would put the question to the person. A refusal changes nothing.
 */
export function askToKeep(at = runningIn(), storage: Pick<StorageManager, "persist"> | undefined = globalThis.navigator?.storage): void {
  if (at.installed) void storage?.persist?.().catch(() => undefined);
}

/** A short name for this browser, for the admin's `service people`: "Chrome on macOS", "Docsworth app on macOS". Never more of the user agent. */
export function browserLabel(ua: string, at: Place = runningIn({ userAgent: ua }, false)): string {
  if (onHomeScreen(at)) return "Home screen on iOS";
  const browser = /\bDocsworthApp\//.test(ua) ? "Docsworth app" : /Edg\//.test(ua) ? "Edge" : /Firefox\//.test(ua) ? "Firefox" : /Chrome\//.test(ua) ? "Chrome" : /Safari\//.test(ua) ? "Safari" : "A browser";
  const os = at.system === "ios" ? "iOS" : /Android/.test(ua) ? "Android" : /Macintosh|Mac OS X/.test(ua) ? "macOS" : /Windows/.test(ua) ? "Windows" : /Linux|CrOS/.test(ua) ? "Linux" : null;
  return os ? `${browser} on ${os}` : browser;
}

export type PastedInvite = { kind: "here"; code: string } | { kind: "elsewhere"; origin: string };

/** A pasted invite link: one for this server (its code), one for another, or null for anything else. */
export function pastedInvite(input: string, here: Pick<Location, "origin">): PastedInvite | null {
  const p = parseInvite(input);
  if (!p) return null;
  return p.origin === here.origin ? { kind: "here", code: p.code } : { kind: "elsewhere", origin: p.origin };
}

/** Whether the extension opened this tab to ask for the browser's token (the fragment, then cleared). */
export function takeExtensionAsk(loc: Here, history: Pick<History, "replaceState">): boolean {
  if (loc.hash !== EXTENSION_ASK) return false;
  clearFragment(loc, history);
  return true;
}

/** The part of `chrome.runtime` Chrome gives a page that an extension's externally_connectable matches. */
export type PageRuntime = { sendMessage?: (id: string, msg: unknown, reply: () => void) => void; lastError?: unknown };

/**
 * Sends the browser's token, or null, to the Docsworth extension: only to its fixed id, and only
 * where Chrome exposes it to this page (on http://127.0.0.1, with the extension installed). A send
 * that fails, or has nobody listening, is ignored: reading lastError keeps Chrome from logging it.
 * Only a serve token is ever sent: a person's (team mode) is null here, since a hand-off is local
 * mode's, and the extension joins a team only by its own invite.
 */
export function sendToExtension(token: string | null, runtime: PageRuntime | undefined = (globalThis as { chrome?: { runtime?: PageRuntime } }).chrome?.runtime): void {
  if (typeof runtime?.sendMessage !== "function") return;
  const msg: BrowserToken = { kind: "docsworth-browser-token", token: token !== null && SERVE_TOKEN_RE.test(token) ? token : null };
  try {
    runtime.sendMessage(DOCSWORTH_EXTENSION_ID, msg, () => void runtime.lastError);
  } catch {
    /* no such extension */
  }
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

/** A repo's session key: one session per repo, since a session is one repo's. */
const sessionKey = (repo: string | null) => (repo ? `${SESSION}:${repo}` : SESSION);
export const keptSession = (storage: Storage, repo: string | null = null) => read(storage, sessionKey(repo));
export const keepSession = (storage: Storage, id: string, repo: string | null = null) => write(storage, sessionKey(repo), id);
export const forgetSession = (storage: Storage, repo: string | null = null) => write(storage, sessionKey(repo), null);

/**
 * Opening the printed link (or a link serve opened, or an invite) in a tab already showing the app
 * changes only the fragment, which doesn't reload the page: reload so the token or code is taken.
 */
export function reloadOnNewToken(target: Pick<Window, "addEventListener"> & { location: Pick<Location, "hash" | "reload"> }): void {
  target.addEventListener("hashchange", () => {
    if (/^#[tci]=/.test(target.location.hash)) target.location.reload();
  });
}
