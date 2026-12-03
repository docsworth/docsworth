import { randomBytes } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { type AccessRules, checkConnectOrigin } from "./auth.js";
import { HttpError, readJson } from "./pair-routes.js";
import { tokenMatches } from "./token.js";

// The single-use code in the link `docsworth serve` opens itself (#c=…). The tab it opened
// trades the code for the token at POST /connect, so what reaches the browser's history
// (which an extension with `history` can read, and history sync can upload) is a code that
// worked once, within a minute, and never again. The link serve prints (#t=…) is unchanged.

export const CODE_TTL_MS = 60_000;
export const CODE_SHAPE = /^[A-Za-z0-9_-]{22}$/; // 16 random bytes, base64url

export type Claim = "claimed" | "again" | "unknown";

/** The one outstanding code, if any. */
export class ConnectCodes {
  private current: { code: string; at: number; used: boolean } | null = null;

  constructor(
    private readonly clock: () => number = Date.now,
    private readonly random: (n: number) => Buffer = randomBytes,
  ) {}

  /** A new code, replacing any outstanding one. */
  issue(): string {
    const code = this.random(16).toString("base64url");
    this.current = { code, at: this.clock(), used: false };
    return code;
  }

  /**
   * "claimed" for the outstanding code, once, within CODE_TTL_MS; "again" for it once it has
   * been claimed; "unknown" for anything else, an expired code included. Compared in constant
   * time, as the token is.
   */
  claim(presented: string): Claim {
    const c = this.current;
    if (!c || !tokenMatches(c.code, presented)) return "unknown";
    if (c.used) return "again";
    if (this.clock() - c.at > CODE_TTL_MS) return "unknown";
    c.used = true;
    return "claimed";
  }
}

export interface ConnectContext {
  codes: ConnectCodes;
  token: string;
  rules: () => AccessRules;
  securityHeaders: Readonly<Record<string, string>>;
  log?: (msg: string) => void;
  maxBodyBytes?: number;
  bodyTimeoutMs?: number;
}

const error = (code: string, message: string) => ({ error: { code, message } });
// One answer for an unknown, expired or used code, so none can be told from another.
const NOT_FOUND = error("not_found", "this link was already used, or has expired");

/**
 * POST /connect `{ "code" }`: the token for the code serve's own link carried, once. Only this
 * server's own pages get in (checkConnectOrigin); nothing is cached, and there are no CORS
 * headers, so no other origin can read an answer. A refusal closes the connection rather than
 * read a body nobody wants.
 */
export async function handleConnect(req: IncomingMessage, res: ServerResponse, ctx: ConnectContext): Promise<void> {
  const send = (status: number, body: unknown, extra: Record<string, string> = {}) => {
    res.writeHead(status, { ...ctx.securityHeaders, "cache-control": "no-store", "content-type": "application/json", ...extra });
    res.end(JSON.stringify(body));
  };
  const verdict = checkConnectOrigin(req, ctx.rules());
  if (!verdict.ok) return send(verdict.status, error("forbidden", verdict.message), { connection: "close" });
  if (req.method !== "POST") return send(405, error("method_not_allowed", "use POST"), { allow: "POST", connection: "close" });
  try {
    const body = await readJson(req, ctx.maxBodyBytes ?? 1024, ctx.bodyTimeoutMs ?? 5000);
    const code = typeof body.code === "string" ? body.code : "";
    const claim = CODE_SHAPE.test(code) ? ctx.codes.claim(code) : "unknown";
    if (claim === "claimed") {
      ctx.log?.("the link it opened was claimed");
      return send(200, { token: ctx.token });
    }
    if (claim === "again") ctx.log?.("the link it opened was used again; reopening it from the browser's history does that, but if the tab it opened first isn't connected, something else took the token: restart with --rotate-token");
    return send(404, NOT_FOUND);
  } catch (err) {
    if (err instanceof HttpError) return send(err.status, error(err.code, err.message), { connection: "close" });
    ctx.log?.(`connect request failed: ${(err as Error).message}`);
    if (!res.headersSent) send(500, error("internal", "internal error"));
  }
}
