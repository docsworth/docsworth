import type { IncomingMessage, ServerResponse } from "node:http";
import type { Identity } from "../acl.js";
import { type AuditLog, actorOf } from "../audit-log.js";
import { type AccessRules, checkPairOrigin, corsHeaders } from "./auth.js";
import type { Requester } from "./dialog.js";
import { NONCE, type Pairings, type PairStep, proof, REQUEST_TTL_S } from "./pairing.js";

// The pairing routes, which need no token: the extension, or the web app's Connect, asks to
// pair (POST /pair: its answer still carries a code, which nothing checks, for extensions built
// before the dialog lost its field), polls (/pair/status), may cancel (/pair/cancel), and before every request
// that carries the token the extension (and the CLI) makes serve prove it holds it
// (/pair/prove). Only the Docsworth extension's Origin or this server's own gets in, every body
// is small and quick, and nothing here is ever cached.

/** An audit log a pairing step goes to, and who to name in it. */
export interface AuditTarget {
  audit: AuditLog | null;
  who: Identity;
}

export interface PairContext {
  pairings: Pairings;
  token: string;
  /** The port serve is bound to. */
  port: () => number;
  rules: () => AccessRules;
  /** Every started repo's audit log: the token reaches each of them. */
  targets: () => AuditTarget[];
  securityHeaders: Readonly<Record<string, string>>;
  log?: (msg: string) => void;
  maxBodyBytes?: number;
  bodyTimeoutMs?: number;
}

export const isPairPath = (pathname: string) => pathname === "/pair" || pathname.startsWith("/pair/");

export class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

const error = (code: string, message: string) => ({ error: { code, message } });
const NOT_FOUND = error("not_found", "no such pairing request");

/**
 * Records a pairing step in every target's audit log. `requested` and `claimed` are awaited and
 * fail closed when any log refuses; the rest are best effort.
 */
export async function recordStep(targets: readonly AuditTarget[], step: PairStep | "requested" | "claimed", claimedOrigin: string): Promise<void> {
  await Promise.all(targets.map((t) => t.audit?.emit({ kind: "pairing", actor: actorOf(t.who), detail: { step, claimed_origin: claimedOrigin } })));
}

export async function handlePair(req: IncomingMessage, res: ServerResponse, pathname: string, ctx: PairContext): Promise<void> {
  const verdict = checkPairOrigin(req, ctx.rules());
  if (!verdict.ok) {
    res.writeHead(verdict.status, { ...ctx.securityHeaders, "cache-control": "no-store", "content-type": "application/json" });
    res.end(JSON.stringify(error("forbidden", verdict.message)));
    return;
  }
  const origin = verdict.origin!;
  // CORS only for an extension: the server's own pages are its own origin. The same verdict
  // says what the dialog names as asking.
  const cors = verdict.cors ? corsHeaders(verdict.cors) : {};
  const requester: Requester = verdict.cors ? "extension" : "page";
  const send = (status: number, body: unknown, extra: Record<string, string> = {}) => {
    res.writeHead(status, { ...ctx.securityHeaders, ...cors, "cache-control": "no-store", "content-type": "application/json", ...extra });
    res.end(JSON.stringify(body));
  };
  if (req.method === "OPTIONS") {
    res.writeHead(204, { ...ctx.securityHeaders, ...cors, "cache-control": "no-store" }).end();
    return;
  }
  if (req.method !== "POST") return send(405, error("method_not_allowed", "use POST"), { allow: "POST, OPTIONS" });

  try {
    await route(req, pathname, ctx, origin, requester, send);
  } catch (err) {
    // Past the Origin gate, even an internal error carries CORS, so the extension can read it.
    if (err instanceof HttpError) return send(err.status, error(err.code, err.message), { connection: "close" });
    ctx.log?.(`pairing request failed: ${(err as Error).message}`);
    if (!res.headersSent) send(500, error("internal", "internal error"));
  }
}

async function route(req: IncomingMessage, pathname: string, ctx: PairContext, origin: string, requester: Requester, send: (status: number, body: unknown, extra?: Record<string, string>) => void): Promise<void> {
  const body = await readJson(req, ctx.maxBodyBytes ?? 1024, ctx.bodyTimeoutMs ?? 5000);
  const field = (name: string) => (typeof body[name] === "string" ? (body[name] as string) : "");

  switch (pathname) {
    case "/pair": {
      const replaces = field("replaces") || undefined;
      const r = await ctx.pairings.create(origin, requester, replaces, () => recordStep(ctx.targets(), "requested", origin));
      if (r.kind === "created") return send(201, { request: r.request, code: r.code, expires_in: REQUEST_TTL_S });
      if (r.kind === "busy") return send(429, error("busy", "a Docsworth dialog is already open"));
      if (r.kind === "paused")
        return send(429, { ...error("too_soon", `pairing is paused after several tries; try again in ${r.retryAfter} s`), retry_after: r.retryAfter }, { "retry-after": String(r.retryAfter) });
      if (r.kind === "cannot_open") return send(503, error("cannot_open", "this server can't show a dialog here; paste the link docsworth serve printed, or run docsworth open"));
      return send(500, error("audit_unavailable", "the audit log couldn't record the request, so no dialog was shown"));
    }
    case "/pair/status": {
      const r = ctx.pairings.status(field("request"));
      if (!r) return send(404, NOT_FOUND);
      if (r.token === undefined) return send(200, { state: r.state });
      try {
        await recordStep(ctx.targets(), "claimed", origin);
      } catch {
        // The approval was taken out synchronously; it is dropped, never put back.
        return send(500, error("audit_unavailable", "the audit log couldn't record the pairing; connect again"));
      }
      return send(200, { state: "approved", token: r.token });
    }
    case "/pair/cancel": {
      const r = ctx.pairings.cancel(field("request"));
      return r ? send(200, { state: r.state }) : send(404, NOT_FOUND);
    }
    case "/pair/prove": {
      const nonce = field("nonce");
      if (!NONCE.test(nonce)) return send(400, error("bad_nonce", "the nonce must be 43 base64url characters"));
      return send(200, { proof: proof(ctx.token, ctx.port(), nonce) });
    }
    default:
      return send(404, NOT_FOUND);
  }
}

/** A small JSON object body: at most `maxBytes`, arriving within `timeoutMs`. */
export function readJson(req: IncomingMessage, maxBytes: number, timeoutMs: number): Promise<Record<string, unknown>> {
  if (Number(req.headers["content-length"]) > maxBytes) return Promise.reject(new HttpError(413, "too_large", `a body of at most ${maxBytes} bytes`));
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let settled = false;
    const fail = (e: HttpError) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      req.removeAllListeners("data");
      req.resume(); // drain whatever else arrives; the response closes the connection
      reject(e);
    };
    const timer = setTimeout(() => fail(new HttpError(408, "too_slow", `the body must arrive within ${timeoutMs} ms`)), timeoutMs);
    timer.unref();
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > maxBytes) return fail(new HttpError(413, "too_large", `a body of at most ${maxBytes} bytes`));
      chunks.push(chunk);
    });
    req.once("error", () => fail(new HttpError(400, "bad_body", "the body couldn't be read")));
    req.once("end", () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const text = Buffer.concat(chunks).toString("utf8");
      try {
        const value: unknown = text.trim() === "" ? {} : JSON.parse(text);
        if (value && typeof value === "object" && !Array.isArray(value)) return resolve(value as Record<string, unknown>);
      } catch {
        /* falls through */
      }
      reject(new HttpError(400, "bad_body", "the body must be a JSON object"));
    });
  });
}
