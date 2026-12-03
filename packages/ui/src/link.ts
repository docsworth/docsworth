// The link `docsworth serve` prints, and the token in it, as the web app and the browser
// extension read what someone pastes. No DOM and no imports, so the extension's worker may
// load it too.

/** A serve token: 32 random bytes, base64url. */
export const TOKEN_RE = /^[A-Za-z0-9_-]{43}$/;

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

/** What was pasted: the link `docsworth serve` printed (server and token), the line it's in, or a token alone. */
export function parsePairing(input: string): { server?: string; token: string } | null {
  const trimmed = input.trim();
  const s = PRINTED_LINE.exec(trimmed)?.[1] ?? trimmed;
  if (TOKEN_RE.test(s)) return { token: s };
  try {
    const u = new URL(s);
    const t = /^#t=([A-Za-z0-9_-]{43})$/.exec(u.hash)?.[1];
    const server = serverOrigin(s);
    return t && server ? { server, token: t } : null;
  } catch {
    return null;
  }
}
