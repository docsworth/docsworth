import { DocsworthError } from "@docsworth/ui";
import { SERVE_TOKEN_RE, serverOrigin } from "@docsworth/ui/link";
import type { TokenStore } from "./token-store.js";

// Before the extension sends its token to Docsworth on this computer, the server must prove it
// holds the same token, for the address the extension is talking to: an HMAC, keyed with the
// token, over a fresh nonce and 127.0.0.1:<port>. A program that took the port while serve was
// stopped, or one relaying to a serve on another port, can't, and gets nothing. A team's server
// (https) proves itself by its certificate instead, and is never asked: its proof would bind
// 127.0.0.1, which it isn't, and asking would send its address a token's proof for nothing.

export type ProofResult = "ok" | "unreachable" | "unrecognised";

/** A listener that accepts the connection and never answers isn't serve: give up on it. */
export const PROOF_TIMEOUT_MS = 5000;

const enc = new TextEncoder();
const b64url = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const unb64url = (s: string) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));

/** Whether `proof` is the HMAC serve gives for this token, port and nonce. */
export async function verifyProof(token: string, port: string, nonce: string, proof: string): Promise<boolean> {
  if (!/^[A-Za-z0-9_-]{43}$/.test(proof)) return false;
  const key = await crypto.subtle.importKey("raw", enc.encode(token), { name: "HMAC", hash: "SHA-256" }, false, ["verify"]);
  return crypto.subtle.verify("HMAC", key, unb64url(proof), enc.encode(`docsworth-serve-proof:v1:127.0.0.1:${port}:${nonce}`));
}

/** Asks the server at `origin` to prove it holds `token`. */
export async function prove(origin: string, token: string, fetchImpl: typeof fetch, timeoutMs = PROOF_TIMEOUT_MS): Promise<ProofResult> {
  if (serverOrigin(origin) !== origin) return "unrecognised"; // only Docsworth on this computer proves
  const nonce = b64url(crypto.getRandomValues(new Uint8Array(32)));
  const signal = AbortSignal.timeout(timeoutMs);
  let res: Response;
  let body: { proof?: unknown } | null;
  try {
    res = await fetchImpl(new URL("/pair/prove", origin), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ nonce }), signal });
    if (res.status !== 200) return "unrecognised";
    body = (await res.json().catch(() => null)) as { proof?: unknown } | null;
  } catch {
    return "unreachable"; // refused, or no answer in time
  }
  const port = new URL(origin).port || "80";
  return typeof body?.proof === "string" && (await verifyProof(token, port, nonce, body.proof)) ? "ok" : "unrecognised";
}

export const unrecognised = (origin: string) =>
  new DocsworthError(
    "unrecognised",
    `The Docsworth at ${new URL(origin).host} doesn't recognise this extension. Its token may have changed, it may belong to another repo, or it may be another program.`,
  );
export const notRunning = () => new DocsworthError("unreachable", "Docsworth isn't running on this computer.");

/** The client's token, for one request: given only after the server proves it holds it. */
export function provingToken(origin: string, token: () => Promise<string | null>, fetchImpl: typeof fetch): () => Promise<string> {
  return async () => {
    const t = await token();
    if (!t || !SERVE_TOKEN_RE.test(t)) throw unrecognised(origin);
    const r = await prove(origin, t, fetchImpl);
    if (r === "unreachable") throw notRunning();
    if (r !== "ok") throw unrecognised(origin);
    return t;
  };
}

/** The same, from the kept token. */
export const provingStoredToken = (origin: string, store: TokenStore, fetchImpl: typeof fetch) => provingToken(origin, () => store.get(), fetchImpl);
