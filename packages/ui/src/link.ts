// The link `docsworth serve` prints, and the token in it, as the web app and the browser
// extension read what someone pastes; in team mode, a team server's origin and the invite link
// `docsworth service invite` prints; and the message the web app hands the extension the
// browser's token in. No DOM and no imports, so the extension's worker may load it too.

/** `docsworth serve`'s token: 32 random bytes, base64url. A local server's only. */
export const SERVE_TOKEN_RE = /^[A-Za-z0-9_-]{43}$/;

/** A person's token on a team server: `dwp_`, a 12-character id (9 bytes) and a 43-character secret (32). */
export const PERSONAL_TOKEN_RE = /^dwp_[A-Za-z0-9_-]{12}_[A-Za-z0-9_-]{43}$/;

/** A token a client may keep: the server's (local mode) or a person's (team mode), each by its fixed lengths. */
export const TOKEN_RE = /^(?:[A-Za-z0-9_-]{43}|dwp_[A-Za-z0-9_-]{12}_[A-Za-z0-9_-]{43})$/;

/** Whether a token is a person's, so a team server's: only a team server issues one, by invite. */
export const isPersonalToken = (token: string) => PERSONAL_TOKEN_RE.test(token);

/** The fragment of an invite link: a single-use code, 16 random bytes, base64url. */
const INVITE = /^#i=([A-Za-z0-9_-]{22})$/;

/** The whole line serve prints, pasted as it is: `docsworth: serving <dir> (<mode>) at <link>`. */
const PRINTED_LINE = /^docsworth: serving .* at (\S+)$/;

/**
 * A server the extension may call, as an origin: http on 127.0.0.1, which also covers
 * `127.1` and `0x7f000001` once parsed. Exactly `localhost` becomes 127.0.0.1, so the address
 * the server proves it answers at (prove.ts) is the one the extension connects to; any
 * other name (`[::1]`, `localhost.`, `a.localhost`, a LAN host) is refused. Else null.
 */
export function serverOrigin(input: string): string | null {
  try {
    const u = new URL(input.trim());
    if (u.protocol !== "http:" || u.username || u.password) return null;
    if (u.hostname === "localhost") u.hostname = "127.0.0.1";
    if (u.hostname !== "127.0.0.1") return null;
    return u.origin;
  } catch {
    return null;
  }
}

/**
 * A team server's origin: https (the TLS front's), with no credentials, path, query or
 * fragment. Http is never a team server's: anywhere but 127.0.0.1 it would carry a person's
 * token in the clear. Else null.
 */
export function teamOrigin(input: string): string | null {
  try {
    const u = new URL(input.trim());
    if (u.protocol !== "https:" || u.username || u.password) return null;
    if (u.pathname !== "/" || u.search || u.hash) return null;
    return u.origin;
  } catch {
    return null;
  }
}

/**
 * A pasted invite link, as `docsworth service invite` prints it: `https://<team origin>/#i=<code>`.
 * The team server's origin and the code, or null.
 */
export function parseInvite(input: string): { origin: string; code: string } | null {
  try {
    const u = new URL(input.trim());
    const code = INVITE.exec(u.hash)?.[1];
    u.hash = "";
    const origin = teamOrigin(u.href);
    return code && origin ? { origin, code } : null;
  } catch {
    return null;
  }
}

/**
 * What was pasted: the link `docsworth serve` printed (server and token), the line it's in, or a
 * token alone. A local server's token only: a person's comes from claiming an invite, never a paste.
 */
export function parsePairing(input: string): { server?: string; token: string } | null {
  const trimmed = input.trim();
  const s = PRINTED_LINE.exec(trimmed)?.[1] ?? trimmed;
  if (SERVE_TOKEN_RE.test(s)) return { token: s };
  try {
    const u = new URL(s);
    const t = /^#t=([A-Za-z0-9_-]{43})$/.exec(u.hash)?.[1];
    const server = serverOrigin(s);
    return t && server ? { server, token: t } : null;
  } catch {
    return null;
  }
}

// Handing the browser's connection to the extension. The extension's Connect, when it keeps no
// token, opens the web app at `<server>/#extension` in a background tab; that tab sends the token
// this browser keeps (or null) to the extension's fixed id, once, and the extension takes it only
// from the tab it opened, and keeps it only once the server proves it holds the same token.

/**
 * The Docsworth extension's id, fixed by the public key in its manifest. Core's
 * `DOCSWORTH_EXTENSION_ID` (src/core/serve/auth.ts) is the same, held so by a test: the web app
 * can't import core.
 */
export const DOCSWORTH_EXTENSION_ID = "nlfifcijdhblbcbkgcaceejecdhknnic";

/** The fragment the extension opens the web app with, to ask for the browser's token. */
export const EXTENSION_ASK = "#extension";

/** The one message the web app sends the extension: this browser's serve token, or null for none. */
export type BrowserToken = { kind: "docsworth-browser-token"; token: string | null };

/** Whether `msg` is exactly a BrowserToken: those two keys, that kind, a serve token's shape or null (never a person's: a hand-off is local mode's). */
export function isBrowserToken(msg: unknown): msg is BrowserToken {
  if (typeof msg !== "object" || msg === null || Array.isArray(msg)) return false;
  if (Object.keys(msg).sort().join(",") !== "kind,token") return false;
  const m = msg as Record<string, unknown>;
  return m.kind === "docsworth-browser-token" && (m.token === null || (typeof m.token === "string" && SERVE_TOKEN_RE.test(m.token)));
}
