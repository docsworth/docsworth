import { DocsworthError } from "@docsworth/ui";
import { parseInvite, PERSONAL_TOKEN_RE, teamOrigin } from "@docsworth/ui/link";
import { DEFAULT_SERVER, keptOrigin, tokenFor } from "./settings.js";
import type { StorageLike } from "./storage.js";
import type { TokenStore } from "./token-store.js";

// A team's Docsworth server (team mode, R30): one server for several people, at an https origin
// behind a TLS front. The extension joins it with an invite link its person pastes: it asks
// Chrome for that origin's host permission (optional in the manifest, so granted one origin at a
// time, by a click), then claims the invite as `client: "extension"` and keeps the person's token
// as it keeps a local one. Nothing is proven first, as it is to Docsworth on this computer: the
// front's certificate proves the server (prove.ts is the local server's).

/** How long any call to a team server may take: one that never answers isn't one to wait on. */
const CALL_TIMEOUT_MS = 10_000;

/**
 * The host permission a team origin needs: its host, at any port, over https only. Chrome's match
 * patterns don't name a port, and the manifest allows only https:// hosts to be asked for.
 */
export const hostPattern = (origin: string) => `https://${new URL(origin).hostname}/*`;

export const TEAM = {
  unreadable: "That isn't an invite link: one looks like https://docs.example.com/#i=… Your team's Docsworth admin sends it.",
  denied: (host: string) => `Chrome didn't allow the extension to reach ${host}. Click Connect with this invite again, and allow it.`,
  used: "This invite was already used, or has expired: an invite works once. Ask your team's Docsworth admin for a new one.",
  limited: "Too many invite links that didn't work were tried on that server in the last minute. Try again in a minute.",
  browserOnly: "This invite is for a guest, who reads in a browser: open its link there. It hasn't been used.",
  forbidden: "That server doesn't answer this extension's id: its admin can allow it with --allow-extension.",
  unreachable: (host: string) => `${host} didn't answer. Check the address, and that you're on the network it's on (its tailnet, say).`,
  garbled: "That server gave an answer this extension doesn't understand.",
  other: (status: number) => `That server answered ${status}. Try again in a moment.`,
  refused: (host: string) => `${host} no longer takes this extension's token: it was revoked, or went unused too long. Ask your team's Docsworth admin for a new invite, and paste it in Connection settings.`,
  unrevoked: (host: string) =>
    `${host} didn't answer when this extension let go of it, so its token there wasn't revoked: it may still work wherever it was copied. Ask that server's admin to revoke it (docsworth service people lists it, and docsworth service revoke ends it).`,
};

/** A join; `unrevoked`, the origin of a team server let go of that couldn't be told to revoke its token. */
export type Joined = { ok: true; origin: string; login: string; unrevoked?: string } | { ok: false; message: string };

export interface JoinDeps {
  /** chrome.permissions.request for these origins: called first, while the click's gesture lasts. */
  request: (origins: string[]) => Promise<boolean>;
  fetch: typeof fetch;
  /** A short name for this client, for the admin's `service people`. */
  label: string;
  /**
   * Keeps the new server and token in place of what's kept (replaceKept): the origin of a team
   * server let go of that couldn't be told to revoke its token, else null.
   */
  keep: (origin: string, token: string) => Promise<string | null>;
}

/**
 * Joins a team's server with a pasted invite link. Call it straight from the click (or the form's
 * submit), with nothing awaited before: Chrome grants a host permission only in a user gesture.
 */
export async function joinTeam(input: string, d: JoinDeps): Promise<Joined> {
  const invite = parseInvite(input);
  if (!invite) return { ok: false, message: TEAM.unreadable };
  const host = new URL(invite.origin).host;
  let granted = false;
  try {
    granted = await d.request([hostPattern(invite.origin)]);
  } catch {
    granted = false; // no gesture, or a pattern Chrome refused: either way, not allowed
  }
  if (!granted) return { ok: false, message: TEAM.denied(host) };
  let res: Response;
  try {
    res = await d.fetch(new URL("/invite/claim", invite.origin), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ code: invite.code, client: "extension", label: d.label }),
      signal: AbortSignal.timeout(CALL_TIMEOUT_MS),
    });
  } catch {
    return { ok: false, message: TEAM.unreachable(host) };
  }
  // Only the status: what answers there may not be Docsworth, so its words are never shown.
  if (res.status === 404) return { ok: false, message: TEAM.used };
  if (res.status === 429) return { ok: false, message: TEAM.limited };
  if (res.status === 403) return { ok: false, message: TEAM.forbidden };
  if (res.status === 409) return { ok: false, message: TEAM.browserOnly };
  if (!res.ok) return { ok: false, message: TEAM.other(res.status) };
  const body = (await res.json().catch(() => null)) as { token?: unknown; login?: unknown } | null;
  if (typeof body?.token !== "string" || !PERSONAL_TOKEN_RE.test(body.token) || typeof body.login !== "string" || !/^[A-Za-z0-9-]{1,39}$/.test(body.login))
    return { ok: false, message: TEAM.garbled };
  const unrevoked = await d.keep(invite.origin, body.token);
  return { ok: true, origin: invite.origin, login: body.login, ...(unrevoked ? { unrevoked } : {}) };
}

/**
 * A page's reload, held while one of its joins is in flight: another page's switch reloads every
 * options page, and a join that had claimed its invite but not yet kept its token would lose it,
 * never kept nor revoked. `during` wraps a join (called at once, so a click's gesture still holds);
 * a reload asked meanwhile happens once the last one ends.
 */
export function heldReload(reload: () => void) {
  let joining = 0;
  let wanted = false;
  return {
    request(): void {
      if (joining) wanted = true;
      else reload();
    },
    during<T>(join: () => Promise<T>): Promise<T> {
      joining++;
      let run: Promise<T>;
      try {
        run = join();
      } catch (err) {
        run = Promise.reject(err);
      }
      return run.finally(() => {
        if (--joining === 0 && wanted) {
          wanted = false;
          reload();
        }
      });
    },
  };
}

/** storage.session: the origins of team servers let go of whose tokens couldn't be revoked (addresses, never secrets). */
const UNREVOKED = "unrevoked";

/** The team servers let go of whose tokens couldn't be revoked, not yet dismissed. */
export async function unrevokedOrigins(session: Pick<StorageLike, "get">): Promise<string[]> {
  const v = (await session.get(UNREVOKED))[UNREVOKED];
  return Array.isArray(v) ? v.filter((o): o is string => typeof o === "string" && teamOrigin(o) === o) : [];
}

/** Adds one to that list, keeping every other: called inside replaceKept's lock, so no page's is lost. */
export async function noteUnrevoked(session: Pick<StorageLike, "get" | "set">, origin: string): Promise<void> {
  const list = await unrevokedOrigins(session);
  if (!list.includes(origin)) await session.set({ [UNREVOKED]: [...list, origin] });
}

/** Dismissed: the list goes. */
export const dismissUnrevoked = (session: Pick<StorageLike, "remove">) => session.remove(UNREVOKED);

/** What replacing or forgetting the kept token needs, from Chrome. */
export interface KeptDeps {
  tokens: TokenStore;
  fetch: typeof fetch;
  /** Keeps a server and token, or forgets the token (settings.ts's saveSettings). */
  save: (server: string, token: string | null) => Promise<void>;
  /** Runs `fn` alone among the extension's pages: navigator.locks, which they share. */
  exclusive: <T>(fn: () => Promise<T>) => Promise<T>;
  /** Gives a team server's host permission back to Chrome. */
  giveBack: (origin: string) => Promise<void>;
  /** Says, across a reload, that a team server let go of couldn't be told to revoke its token. */
  unrevoked: (origin: string) => Promise<void>;
}

/**
 * Keeps a newly claimed token in place of what's kept, as one step no other extension page
 * interleaves with: what's kept is read inside it, and a team server's token there is revoked at
 * its own origin first, whichever page kept it. The new token is kept even when that server can't
 * be told (its invite is used up by then); that server's origin is said, and answered.
 */
export function replaceKept(d: KeptDeps, origin: string, token: string): Promise<string | null> {
  return d.exclusive(async () => {
    const kept = await d.tokens.get();
    const old = keptOrigin(kept);
    let unrevoked: string | null = null;
    if (old) {
      if (!(await revokeTeam(old, kept, d.fetch))) {
        unrevoked = old;
        await d.unrevoked(old).catch(() => undefined);
      }
      if (hostPattern(old) !== hostPattern(origin)) await d.giveBack(old).catch(() => undefined);
    }
    await d.save(origin, token);
    return unrevoked;
  });
}

/**
 * Disconnect from a team server, as one step no other extension page interleaves with: its token
 * revoked there, then forgotten, the extension back on Docsworth on this computer and the host
 * permission given back. When the server can't be told, nothing changes unless `anyway`: false.
 * A token another page kept meanwhile for another server is left as it is.
 */
export function forgetKept(d: KeptDeps, server: string, anyway: boolean): Promise<boolean> {
  return d.exclusive(async () => {
    const kept = await d.tokens.get();
    if (keptOrigin(kept) !== server) return true; // not this server's any more: nothing of it to forget
    if (!(await revokeTeam(server, kept, d.fetch)) && !anyway) return false;
    await d.save(DEFAULT_SERVER, null);
    await d.giveBack(server).catch(() => undefined);
    return true;
  });
}

/**
 * Disconnect from a team server as the options page runs it (forgetKept), with the page's reload
 * held until it ends, as a join's is: the page reads the server again on the token's marker, which
 * moves before the address and the host permission are put back, and a reload then would cut them
 * off.
 */
export function disconnectHeld(d: KeptDeps, server: string, reload: Pick<ReturnType<typeof heldReload>, "during">) {
  return (anyway: boolean) => reload.during(() => forgetKept(d, server, anyway));
}

export type TeamCheck = { state: "ok"; login: string } | { state: "unrecognised" | "unreachable" };

/**
 * Who the kept token is on its team server (`GET /me`), or why it isn't anyone there. `kept` is
 * the token store's value: only a token bound to exactly `origin` is sent.
 */
export async function checkTeam(origin: string, kept: string | null, fetchImpl: typeof fetch): Promise<TeamCheck | { state: "none" }> {
  const token = tokenFor(origin, kept);
  if (!token) return { state: "none" };
  let res: Response;
  try {
    res = await fetchImpl(new URL("/me", origin), { headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(CALL_TIMEOUT_MS) });
  } catch {
    return { state: "unreachable" };
  }
  if (res.status === 401) return { state: "unrecognised" };
  const body = res.ok ? ((await res.json().catch(() => null)) as { login?: unknown } | null) : null;
  return typeof body?.login === "string" && /^[A-Za-z0-9-]{1,39}$/.test(body.login) ? { state: "ok", login: body.login } : { state: "unreachable" };
}

/**
 * Revokes the kept token on its team server (`POST /me/revoke`): Disconnect. True once the server
 * no longer takes it, now or already (a 401); false when it couldn't be told. `kept` is the token
 * store's value: only a token bound to exactly `origin` is sent.
 */
export async function revokeTeam(origin: string, kept: string | null, fetchImpl: typeof fetch): Promise<boolean> {
  const token = tokenFor(origin, kept);
  if (!token) return true; // nothing kept for this server
  try {
    const res = await fetchImpl(new URL("/me/revoke", origin), { method: "POST", headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(CALL_TIMEOUT_MS) });
    return res.ok || res.status === 401;
  } catch {
    return false;
  }
}

/**
 * The kept token, read again for each request to a team server: no proof, so only the token bound
 * to exactly this origin. A client still aimed here after the person joined another server finds
 * none, and sends nothing.
 */
export function teamToken(origin: string, kept: () => Promise<string | null>): () => Promise<string> {
  return async () => {
    const t = tokenFor(origin, await kept());
    if (!t) throw new DocsworthError("unauthorized", TEAM.refused(new URL(origin).host));
    return t;
  };
}
