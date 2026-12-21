// Where the server is and how to reach it: Docsworth on this computer (http on 127.0.0.1, local
// mode), or a team's server (its https origin, team mode). The server's address isn't a secret and
// goes to storage.local. The token goes to the extension's own IndexedDB (token-store.ts), which
// content scripts can't read: never to storage.local, which they can.

export const DEFAULT_SERVER = "http://127.0.0.1:4747";
const SERVER = "server";
/** On a server of several repos (the login service), the one the panel shows: a name, never a secret. */
export const REPO = "repo";
/** Set to a time (never a secret) whenever the token is saved or forgotten, so open pages start over. */
export const PAIRED = "paired";
/** Each pairing request in flight is kept under `pairing:<id>`, shared by the options page and the panel. */
export const PAIRING_PREFIX = "pairing:";

// The pasted-link parser is shared with the web app's connect screen.
import { PERSONAL_TOKEN_RE, SERVE_TOKEN_RE, serverOrigin, teamOrigin } from "@docsworth/ui/link";
import { REPO_NAME } from "@docsworth/ui/base";
import { PENDING_PREFIX } from "./contract.js";
import type { StorageLike } from "./storage.js";
import type { TokenStore } from "./token-store.js";

export { parsePairing, serverOrigin, TOKEN_RE } from "@docsworth/ui/link";

/**
 * A server the extension may talk to, as an origin: Docsworth on this computer (http on
 * 127.0.0.1) or a team's server (https). Http anywhere but 127.0.0.1 is refused: a token would
 * cross the network in the clear. Else null.
 */
export const extensionServer = (input: string): string | null => serverOrigin(input) ?? teamOrigin(input);

/** Whether a server is a team's (https), so team mode: people's tokens, no pairing and no proof. */
export const isTeamServer = (server: string): boolean => teamOrigin(server) !== null;

/** The token a server takes: a team server a person's, a local one `docsworth serve`'s. */
const fits = (server: string, token: string) => (isTeamServer(server) ? PERSONAL_TOKEN_RE : SERVE_TOKEN_RE).test(token);

/**
 * A person's token is kept bound to the team origin that issued it, in the one value written: a
 * team server has no proof, so nothing else would stop a client still aimed at one team server
 * (a panel open while the person joins another) from sending it the other's token.
 */
const bind = (origin: string, token: string) => `${origin} ${token}`;

/** The team origin a kept value is bound to, or null for a local server's token, or nothing. */
export function keptOrigin(kept: string | null): string | null {
  const at = kept?.indexOf(" ") ?? -1;
  if (kept == null || at < 0) return null;
  const origin = kept.slice(0, at);
  return tokenFor(origin, kept) ? origin : null;
}

/**
 * The person's token kept for exactly `origin`, or null: what's kept for another server, a local
 * server's token, or anything else is never given out for it. Every read for a team server goes
 * through here.
 */
export function tokenFor(origin: string, kept: string | null): string | null {
  const at = kept?.indexOf(" ") ?? -1;
  if (kept == null || at < 0) return null;
  const token = kept.slice(at + 1);
  return kept.slice(0, at) === origin && isTeamServer(origin) && PERSONAL_TOKEN_RE.test(token) ? token : null;
}

type Areas = { local: Pick<StorageLike, "get" | "set">; session: StorageLike };

export async function loadSettings(areas: Pick<Areas, "local">, tokens: TokenStore): Promise<{ server: string; token: string | null; repo: string | null }> {
  const [local, token] = await Promise.all([areas.local.get([SERVER, REPO]), tokens.get()]);
  const repo = String(local[REPO] ?? "");
  // A person's token names its team server in the one value kept, written in one transaction:
  // that's the server, whatever address storage.local holds (another page's local save may have
  // written its address just after a join's). The address is the server only for a serve token,
  // or none.
  const server = keptOrigin(token) ?? extensionServer(String(local[SERVER] ?? "")) ?? DEFAULT_SERVER;
  return {
    server,
    // Only the token for this server: a team server's bound to its very origin, a local server's
    // a serve token. Any other (another server's, mid-switch) is no token here.
    token: typeof token !== "string" ? null : isTeamServer(server) ? tokenFor(server, token) : SERVE_TOKEN_RE.test(token) ? token : null,
    repo: REPO_NAME.test(repo) ? repo : null,
  };
}

/**
 * A page opened for `server` starts over when the server changes to another (a pasted link for
 * another port, another page's join, a team's Disconnect): `restart` is called. The server is read
 * as loadSettings reads it, on a change of address or of the token (the marker): a kept team token
 * names the server, so a team's Disconnect can change it while writing the address already
 * stored, which Chrome reports as no change. Only for another server: a local Disconnect keeps the
 * same one, and must not reload. Once only: the marker and the address each report one change,
 * and a second reload while the first is on its way would restart its navigation. For
 * chrome.storage.onChanged.
 */
export function onServerChange(areas: Pick<Areas, "local">, tokens: TokenStore, server: string, restart: () => void) {
  let asked = false;
  return async (changes: Record<string, unknown>, area: string): Promise<void> => {
    if (asked || !((area === "local" && SERVER in changes) || (area === "session" && PAIRED in changes))) return;
    const now = await loadSettings(areas, tokens).catch(() => null);
    if (!now || now.server === server || asked) return;
    asked = true;
    restart();
  };
}

/** Chooses the repo the panel shows, on a server of several: its name, in storage.local beside the address. */
export async function chooseRepo(areas: Pick<Areas, "local">, name: string): Promise<void> {
  if (!REPO_NAME.test(name)) throw new Error("that isn't a repo's name");
  await areas.local.set({ [REPO]: name });
}

/**
 * Of the repos a server lists, the one to show: the chosen one while it's listed, else the
 * first. On a local server, null for a server of one repo, or one that lists none: the panel
 * then uses /mcp. A team server answers only /r/<name>/mcp (a person may see one repo of
 * several), so there it's the one listed whenever there's one, and null only when none is.
 */
export function pickRepo(listed: readonly { name: string }[] | null, chosen: string | null, mode: "team" | "local" = "local"): string | null {
  if (!listed || listed.length === 0 || (mode === "local" && listed.length < 2)) return null;
  return listed.some((r) => r.name === chosen) ? chosen : listed[0]!.name;
}

/**
 * Saves the token to the token store and the server to storage.local, in that order: a page
 * that reloads on the address changing must find the token already committed. Every window's
 * kept session goes, so each panel starts over in a new one; PAIRED changes either way, so
 * open pages hear of it. Forgetting the token (null) also removes the captures waiting for a
 * panel, and any pairing in flight.
 */
export async function saveSettings(areas: Areas, tokens: TokenStore, server: string, token: string | null): Promise<void> {
  const origin = savedOrigin(server, token);
  await drop(areas.session, await staleKeys(areas.session, token === null));
  if (token === null) await tokens.clear();
  else await tokens.set(kept(origin, token));
  await areas.session.set({ [PAIRED]: Date.now() });
  await writeAddress(areas.local, origin);
}

/** A page's own save: whether it kept the server and token, or forgot the token. */
export type Save = (server: string, token: string | null) => Promise<boolean>;

/**
 * Reads the token store now, as a page on Docsworth on this computer acts (a click), and gives
 * the save for what it then does: Advanced's pasted link, or its Disconnect (saveSettingsIf).
 */
export async function localSave(areas: Areas, tokens: TokenStore): Promise<Save> {
  const seen = await tokens.snapshot();
  return (server, token) => saveSettingsIf(areas, tokens, seen, server, token);
}

/**
 * saveSettings for a page on Docsworth on this computer, which doesn't take the lock team writes
 * share (team.ts's replaceKept): done only if the token store is still as `seen` read it when the
 * page acted, and only over a serve token or none. Another page's join of a team's server moves
 * the generation on, or was kept already (that page's address, written next, reloads this one),
 * and a person's token is revoked only where it's known: one written over would stay live on its
 * server with no one holding it. False, writing nothing, when it wasn't done.
 *
 * The address goes in step with the token: written only once the token was, and only while the
 * token is still this save's. A page that saved or forgot one since writes its own address after
 * its token, so the address kept is always that of the token kept.
 */
export async function saveSettingsIf(areas: Areas, tokens: TokenStore, seen: { token: string | null; generation: number }, server: string, token: string | null): Promise<boolean> {
  const origin = savedOrigin(server, token);
  if (keptOrigin(seen.token) !== null) return false;
  // What saveSettings drops is read before the write, as it reads it, but dropped only once this
  // write is done, still before the marker panels start over on: a refused save drops nothing,
  // and a Connect another page starts after this token is forgotten keeps its pairing request.
  const stale = await staleKeys(areas.session, token === null);
  const done = token === null ? await tokens.clearIf(seen.generation) : await tokens.setIf(seen.generation, kept(origin, token));
  if (!done) return false;
  await drop(areas.session, stale);
  await areas.session.set({ [PAIRED]: Date.now() });
  if ((await tokens.snapshot()).generation === seen.generation + 1) await writeAddress(areas.local, origin);
  return true;
}

/** The origin a token is saved for: a server the extension may call, with a token of the kind it takes. */
function savedOrigin(server: string, token: string | null): string {
  const origin = extensionServer(server);
  if (!origin) throw new Error("the server must be http://127.0.0.1:<port>, or a team server's https:// address");
  if (token !== null && !fits(origin, token))
    throw new Error(isTeamServer(origin) ? "that isn't a person's token for a team server" : "that isn't a docsworth serve token");
  return origin;
}

/** The server's address, in storage.local: never a secret. */
const writeAddress = (local: Areas["local"], origin: string) => local.set({ [SERVER]: origin });

/** The value kept in the token store: a person's token bound to its team origin, a serve token as it is. */
const kept = (origin: string, token: string) => (isTeamServer(origin) ? bind(origin, token) : token);

/** What a save drops: every window's kept session; forgetting the token, the captures waiting for a panel and any pairing in flight too. */
async function staleKeys(session: StorageLike, forgetting: boolean): Promise<string[]> {
  return Object.keys(await session.get(null)).filter(
    (k) => k.startsWith(SESSION_PREFIX) || (forgetting && (k.startsWith(PENDING_PREFIX) || k.startsWith(PAIRING_PREFIX))),
  );
}

const drop = async (session: StorageLike, keys: string[]) => void (keys.length && (await session.remove(keys)));

/** Where a window's side panel keeps its MCP session, per repo, so reopening the panel resumes it. */
const SESSION_PREFIX = "session:";
export const sessionKey = (window: number, repo: string | null = null) => `${SESSION_PREFIX}${window}${repo ? `:${repo}` : ""}`;
