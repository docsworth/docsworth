import type { IncomingMessage } from "node:http";
import { tokenMatches } from "./token.js";

// Who may talk to `docsworth serve`. It listens on 127.0.0.1 only, and on top of that
// every request must name this server as its Host (a DNS-rebound page names its own),
// and a browser request's Origin must be this server or an extension the user allowed.
// /mcp also needs the bearer token. There are no cookies: nothing a browser attaches on
// its own can authorize a request, so another site can't make one on the user's behalf.

/** A Chromium extension id: 32 letters a to p. */
export const EXTENSION_ID = /^[a-p]{32}$/;

/**
 * The Docsworth extension's id. Its manifest carries the public key this id is derived from,
 * so every install has it. It is public and proves nothing (an extension can forge its
 * Origin); it only lets the extension reach this server without --allow-extension.
 */
export const DOCSWORTH_EXTENSION_ID = "nlfifcijdhblbcbkgcaceejecdhknnic";

export interface AccessRules {
  port: number;
  token: string;
  /** Extension ids allowed to call /mcp from `chrome-extension://<id>`. */
  extensions: ReadonlySet<string>;
  /**
   * Team mode: the https origin people use, through a TLS front that forwards to this server
   * on 127.0.0.1, and the Host a browser names for it. The app is then served from that origin
   * only: the loopback origin isn't the app's, so a token is only ever kept under one origin.
   */
  team?: { origin: string; host: string };
}

export type Verdict =
  | {
      ok: true;
      /** The origin to answer with CORS headers, for an allowed extension. */
      cors?: string;
      /** The request's Origin, where a route needs one (pairing's). */
      origin?: string;
    }
  | { ok: false; status: 401 | 403; message: string };

const loopback = (port: number) => [`http://127.0.0.1:${port}`, `http://localhost:${port}`];
/** The app's own origins: the team origin in team mode, else the loopback ones. */
const own = (rules: AccessRules) => (rules.team ? [rules.team.origin] : loopback(rules.port));

const allowedExtension = (id: string | undefined, rules: AccessRules) => id !== undefined && (id === DOCSWORTH_EXTENSION_ID || rules.extensions.has(id));

function checkHost(req: IncomingMessage, rules: AccessRules): Verdict {
  const host = req.headers.host;
  if (host === `127.0.0.1:${rules.port}` || host === `localhost:${rules.port}`) return { ok: true };
  // In team mode, also the team origin's host: what the front forwards, as the browser named it.
  // A front that rewrites Host to 127.0.0.1 is let in above; a DNS-rebound page names its own.
  if (rules.team && host?.toLowerCase() === rules.team.host) return { ok: true };
  return {
    ok: false,
    status: 403,
    message: rules.team
      ? `this server answers only to ${rules.team.host}, and to 127.0.0.1 and localhost on its own port`
      : "this server answers only to 127.0.0.1 and localhost on its own port",
  };
}

/** Whether a request names the team origin's host (not loopback): the admin routes refuse it. */
export function namesTeamHost(req: IncomingMessage, rules: AccessRules): boolean {
  return Boolean(rules.team && req.headers.host?.toLowerCase() === rules.team.host);
}

/** Host and Origin, checked on every request but pairing's and /connect's, static files included. */
export function checkOrigin(req: IncomingMessage, rules: AccessRules): Verdict {
  const host = checkHost(req, rules);
  if (!host.ok) return host;
  const origin = req.headers.origin;
  if (origin === undefined || own(rules).includes(origin)) return { ok: true };
  if (allowedExtension(/^chrome-extension:\/\/([a-p]{32})$/.exec(origin)?.[1], rules)) return { ok: true, cors: origin };
  return { ok: false, status: 403, message: "requests from this origin are not allowed; an extension must be allowed with --allow-extension" };
}

/**
 * Host and Origin for the pairing routes, which need no token: the Docsworth extension or one
 * allowed with --allow-extension, or this server's own pages (the web app's Connect), named in
 * an Origin that is present. Not another site, and not a request without an Origin. Only an
 * extension gets CORS headers: the server's own pages are the same origin.
 *
 * In team mode only /pair/prove gets here (the rest answer `team_mode`). It also takes the
 * loopback origin, which the CLI's proof sends: a proof carries no token, it only shows that
 * the server holds one.
 */
export function checkPairOrigin(req: IncomingMessage, rules: AccessRules): Verdict {
  const host = checkHost(req, rules);
  if (!host.ok) return host;
  const origin = req.headers.origin;
  const pages = rules.team ? [rules.team.origin, ...loopback(rules.port)] : loopback(rules.port);
  if (origin !== undefined && pages.includes(origin)) return { ok: true, origin };
  if (origin !== undefined && allowedExtension(/^chrome-extension:\/\/([a-p]{32})$/.exec(origin)?.[1], rules)) return { ok: true, origin, cors: origin };
  return { ok: false, status: 403, message: "only the Docsworth browser extension, or this server's own pages, can pair with this server" };
}

/**
 * Host and Origin for /connect, which needs no token: only this server's own pages, named in
 * an Origin that is present. Not an extension (it pairs instead), not another site, and not a
 * request without an Origin, which a browser's POST from a page always sends.
 */
export function checkConnectOrigin(req: IncomingMessage, rules: AccessRules): Verdict {
  const host = checkHost(req, rules);
  if (!host.ok) return host;
  const origin = req.headers.origin;
  if (origin !== undefined && loopback(rules.port).includes(origin)) return { ok: true };
  return { ok: false, status: 403, message: "only this server's own pages can connect" };
}

/**
 * Host and Origin for /invite/claim, team mode's, which needs no token: the team origin's own
 * pages, or the Docsworth extension or one allowed (which gets CORS headers), named in an Origin
 * that is present. Not the loopback origin, not another site.
 */
export function checkClaimOrigin(req: IncomingMessage, rules: AccessRules): Verdict {
  const host = checkHost(req, rules);
  if (!host.ok) return host;
  const origin = req.headers.origin;
  if (rules.team && origin === rules.team.origin) return { ok: true, origin };
  if (origin !== undefined && allowedExtension(/^chrome-extension:\/\/([a-p]{32})$/.exec(origin)?.[1], rules)) return { ok: true, origin, cors: origin };
  return { ok: false, status: 403, message: "only this server's own pages, or the Docsworth browser extension, can claim an invite" };
}

/** The bearer token, checked on every /mcp request after checkOrigin. */
export function checkToken(req: IncomingMessage, rules: AccessRules): Verdict {
  const m = /^Bearer (\S+)$/.exec(req.headers.authorization ?? "");
  return tokenMatches(rules.token, m?.[1]) ? { ok: true } : { ok: false, status: 401, message: "a valid bearer token is required" };
}

/** CORS headers for an allowed extension origin, on preflights and on responses. */
export function corsHeaders(origin: string): Record<string, string> {
  return {
    "access-control-allow-origin": origin,
    "access-control-allow-methods": "GET, POST, DELETE",
    "access-control-allow-headers": "authorization, content-type, accept, mcp-session-id, mcp-protocol-version, last-event-id",
    "access-control-expose-headers": "mcp-session-id",
    "access-control-max-age": "600",
    vary: "Origin",
  };
}
