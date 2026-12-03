// Where the server is and how to reach it. The server's address isn't a secret and goes to
// storage.local. The token goes to the extension's own IndexedDB (token-store.ts), which
// content scripts can't read: never to storage.local, which they can.

export const DEFAULT_SERVER = "http://127.0.0.1:4747";
const SERVER = "server";
/** Set to a time (never a secret) whenever the token is saved or forgotten, so open pages start over. */
export const PAIRED = "paired";
/** Each pairing request in flight is kept under `pairing:<id>`, shared by the options page and the panel. */
export const PAIRING_PREFIX = "pairing:";

// The pasted-link parser is shared with the web app's connect screen.
import { serverOrigin, TOKEN_RE } from "@docsworth/ui/link";
import { PENDING_PREFIX } from "./contract.js";
import type { StorageLike } from "./storage.js";
import type { TokenStore } from "./token-store.js";

export { parsePairing, serverOrigin, TOKEN_RE } from "@docsworth/ui/link";

type Areas = { local: Pick<StorageLike, "get" | "set">; session: StorageLike };

export async function loadSettings(areas: Pick<Areas, "local">, tokens: TokenStore): Promise<{ server: string; token: string | null }> {
  const [local, token] = await Promise.all([areas.local.get(SERVER), tokens.get()]);
  return {
    server: serverOrigin(String(local[SERVER] ?? "")) ?? DEFAULT_SERVER,
    token: typeof token === "string" && TOKEN_RE.test(token) ? token : null,
  };
}

/**
 * Saves the token to the token store and the server to storage.local, in that order: a page
 * that reloads on the address changing must find the token already committed. Every window's
 * kept session goes, so each panel starts over in a new one; PAIRED changes either way, so
 * open pages hear of it. Forgetting the token (null) also removes the captures waiting for a
 * panel, and any pairing in flight.
 */
export async function saveSettings(areas: Areas, tokens: TokenStore, server: string, token: string | null): Promise<void> {
  const origin = serverOrigin(server);
  if (!origin) throw new Error("the server must be http://127.0.0.1:<port>");
  if (token !== null && !TOKEN_RE.test(token)) throw new Error("that isn't a docsworth serve token");
  const stale = Object.keys(await areas.session.get(null)).filter(
    (k) => k.startsWith(SESSION_PREFIX) || (token === null && (k.startsWith(PENDING_PREFIX) || k.startsWith(PAIRING_PREFIX))),
  );
  if (stale.length) await areas.session.remove(stale);
  if (token === null) await tokens.clear();
  else await tokens.set(token);
  await areas.session.set({ [PAIRED]: Date.now() });
  await areas.local.set({ [SERVER]: origin });
}

/** Where a window's side panel keeps its MCP session, so reopening the panel resumes it. */
const SESSION_PREFIX = "session:";
export const sessionKey = (window: number) => `${SESSION_PREFIX}${window}`;
