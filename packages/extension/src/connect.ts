import { PAIRED, PAIRING_PREFIX, TOKEN_RE } from "./settings.js";
import type { StorageLike } from "./storage.js";
import type { TokenStore } from "./token-store.js";

// Connecting the extension: Connect asks serve to pair, serve shows a native dialog, the
// person types the code shown here into it, and this polls until serve hands the token over.
// Each request in flight is kept in storage.session (trusted contexts only) under its own key,
// `pairing:<id>`, so removing one can never remove another. Both the options page and the side
// panel follow the newest one, so they show the same code, and either can cancel it.

/** Serve's code alphabet (core's pairing.ts): no 0, 1, I, L or O. */
export const CODE = /^[ABCDEFGHJKMNPQRSTUVWXYZ23456789]{4}$/;
const REQUEST = /^[A-Za-z0-9_-]{22}$/;

export const MESSAGES = {
  notRunning: "Docsworth isn't running on this computer.",
  notNow: "Not connected: the Docsworth dialog was answered Not now, which Return and Escape also do. Click Connect, type the code, then click Allow.",
  mismatch: "The code didn't match. Click Connect to try again.",
  timedOut: "The Docsworth dialog timed out. It may have been behind a full-screen window or on another desktop.",
  interrupted: "The connection request was interrupted. Click Connect to try again.",
  cannotShow: "This computer can't show Docsworth's dialog. Paste the link docsworth serve printed, under Advanced.",
  busy: "A Docsworth dialog is already open. Click Not now there, then Connect again.",
  paused: (seconds: number) => `Connecting is paused for ${Math.max(1, Math.ceil(seconds / 60))} minutes after several tries. You can still paste the link under Advanced.`,
  garbled: "Docsworth gave an answer this extension doesn't understand.",
  /** Any other answer. Only the status: what answers on the port may not be Docsworth, so its words are never shown. */
  other: (status: number) => `Docsworth answered ${status}. Click Connect to try again.`,
  forbidden: "This Docsworth doesn't answer this extension's id. A development build needs docsworth serve --allow-extension, under Advanced.",
};

/** How long any call to serve may take: a listener that never answers is one that isn't serve. */
const CALL_TIMEOUT_MS = 10_000;

export type PairingRecord = { server: string; request: string; code: string; expires: number };

export type ConnectView =
  | { kind: "idle" }
  | { kind: "starting" }
  | { kind: "waiting"; code: string; port: string }
  | { kind: "connected" }
  | { kind: "error"; message: string; advanced?: boolean };

export interface ConnectDeps {
  server: string;
  fetch: typeof fetch;
  session: StorageLike;
  tokens: TokenStore;
  /** Calls back when any key starting with `prefix` changes in storage.session; returns an unsubscribe. */
  watch: (prefix: string, cb: () => void) => () => void;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  pollMs?: number;
}

const portOf = (server: string) => new URL(server).port || "80";
const keyOf = (request: string) => `${PAIRING_PREFIX}${request}`;
const waiting = (rec: PairingRecord): ConnectView => ({ kind: "waiting", code: rec.code, port: portOf(rec.server) });

function isRecord(v: unknown, server: string): v is PairingRecord {
  const r = v as PairingRecord | null;
  return !!r && r.server === server && REQUEST.test(String(r.request)) && CODE.test(String(r.code)) && typeof r.expires === "number";
}

export class Connector {
  private inFlight = false;
  /** The request this page follows; a loop for any other is superseded. */
  private current: string | null = null;
  private stopped = false;
  private readonly unwatch: () => void;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(
    private readonly d: ConnectDeps,
    private readonly onView: (v: ConnectView) => void,
  ) {
    this.now = d.now ?? Date.now;
    this.sleep = d.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    // A request the other page starts, or replaces, is followed here too.
    this.unwatch = d.watch(PAIRING_PREFIX, () => void this.follow());
  }

  /** Shows and polls the newest live request, if this page isn't following it already. */
  async follow(): Promise<void> {
    if (this.stopped) return;
    const rec = await this.latest();
    if (!rec || this.current === rec.request || this.stopped) return;
    this.current = rec.request;
    this.onView(waiting(rec));
    void this.poll(rec, await this.d.tokens.get());
  }

  /** On opening the page: picks up a request already in flight. */
  resume(): Promise<void> {
    return this.follow();
  }

  async connect(): Promise<void> {
    if (this.inFlight || this.stopped) return; // a second click while the first is still asking
    this.inFlight = true;
    try {
      this.onView({ kind: "starting" });
      const before = await this.d.tokens.get();
      const prior = await this.latest();
      let res: Response;
      try {
        res = await this.post("/pair", prior ? { replaces: prior.request } : {});
      } catch {
        return this.onView({ kind: "error", message: MESSAGES.notRunning });
      }
      const body = (await res.json().catch(() => null)) as { request?: unknown; code?: unknown; expires_in?: unknown; retry_after?: unknown; error?: { code?: string } } | null;
      if (res.status === 201) {
        const rec = { server: this.d.server, request: String(body?.request), code: String(body?.code), expires: this.now() + (Number(body?.expires_in) || 120) * 1000 };
        if (!isRecord(rec, this.d.server)) return this.onView({ kind: "error", message: MESSAGES.garbled });
        this.current = rec.request; // the prior request's loop is superseded from here on
        await this.d.session.set({ [keyOf(rec.request)]: rec });
        if (prior) await this.d.session.remove(keyOf(prior.request)); // serve cancelled it
        this.onView(waiting(rec));
        void this.poll(rec, before);
        return;
      }
      if (res.status === 429 && body?.error?.code === "too_soon") {
        // A replace that tripped the pause: serve cancelled the prior request, so it's done here too.
        if (prior) {
          if (this.current === prior.request) this.current = null;
          await this.d.session.remove(keyOf(prior.request));
        }
        return this.onView({ kind: "error", message: MESSAGES.paused(Number(body.retry_after) || 600) });
      }
      if (res.status === 429) return this.onView({ kind: "error", message: MESSAGES.busy });
      if (res.status === 503) return this.onView({ kind: "error", message: MESSAGES.cannotShow, advanced: true });
      if (res.status === 403) return this.onView({ kind: "error", message: MESSAGES.forbidden, advanced: true });
      // Any other refusal leaves the prior request as serve has it: show its code again.
      if (prior && (await this.latest())?.request === prior.request) return this.onView(waiting(prior));
      return this.onView({ kind: "error", message: MESSAGES.other(res.status) });
    } finally {
      this.inFlight = false;
    }
  }

  async cancel(): Promise<void> {
    const rec = await this.latest();
    this.current = null;
    if (rec) {
      await this.d.session.remove(keyOf(rec.request));
      await this.post("/pair/cancel", { request: rec.request }).catch(() => undefined);
    }
    this.onView({ kind: "idle" });
  }

  /** The page is going: stop polling and watching. */
  stop(): void {
    this.stopped = true;
    this.unwatch();
  }

  private superseded(rec: PairingRecord): boolean {
    return this.stopped || this.current !== rec.request;
  }

  private async poll(rec: PairingRecord, before: string | null): Promise<void> {
    while (!this.superseded(rec)) {
      await this.sleep(this.d.pollMs ?? 1000);
      if (this.superseded(rec)) return;
      if (!(await this.stored(rec.request))) return this.vanished(rec, before);
      if (this.superseded(rec)) return;
      let res: Response;
      try {
        res = await this.post("/pair/status", { request: rec.request });
      } catch {
        if (this.superseded(rec)) return;
        if (this.now() < rec.expires) continue; // serve may be back in a moment
        return this.end(rec, MESSAGES.interrupted);
      }
      if (this.superseded(rec)) return;
      if (res.status === 404) return this.gone(rec, before);
      if (res.status !== 200) {
        if (this.now() < rec.expires) continue;
        return this.end(rec, MESSAGES.interrupted);
      }
      const body = (await res.json().catch(() => null)) as { state?: string; token?: unknown } | null;
      if (this.superseded(rec)) return;
      switch (body?.state) {
        case "pending":
          continue;
        case "approved": {
          if (typeof body.token !== "string" || !TOKEN_RE.test(body.token)) return this.end(rec, MESSAGES.garbled);
          await this.d.tokens.set(body.token); // the token first; then the request goes; then the marker panels reload on
          await this.d.session.remove(keyOf(rec.request));
          await this.d.session.set({ [PAIRED]: this.now() });
          if (!this.stopped) this.onView({ kind: "connected" });
          return;
        }
        case "declined":
          return this.end(rec, MESSAGES.notNow);
        case "mismatch":
          return this.end(rec, MESSAGES.mismatch);
        case "expired":
          return this.end(rec, MESSAGES.timedOut);
        case "failed":
          return this.end(rec, MESSAGES.cannotShow, true);
        case "cancelled":
          // Cancelled here, by the other page, or replaced: follow whatever is current now.
          await this.d.session.remove(keyOf(rec.request));
          return this.vanished(rec, before);
        default:
          return this.end(rec, MESSAGES.garbled);
      }
    }
  }

  /** The request's record is gone: collected, ended, cancelled or replaced, here or by the other page. */
  private async vanished(rec: PairingRecord, before: string | null): Promise<void> {
    if (this.superseded(rec)) return;
    const token = await this.d.tokens.get();
    if (this.superseded(rec)) return;
    if (token !== null && token !== before) return this.onView({ kind: "connected" }); // a new token: not one cleared
    // The other page may have seen it end: serve keeps an end state for two minutes, so ask,
    // and say what happened here too.
    const ended = await this.endState(rec);
    if (this.superseded(rec)) return;
    if (ended) return this.onView({ kind: "error", message: ended.message, ...(ended.advanced ? { advanced: true } : {}) });
    this.current = null;
    await this.follow(); // a newer request, if the other page made one
    if (this.current === null && !this.stopped) this.onView({ kind: "idle" });
  }

  /** How serve says the request ended, if it did: its message. */
  private async endState(rec: PairingRecord): Promise<{ message: string; advanced?: boolean } | null> {
    try {
      const res = await this.post("/pair/status", { request: rec.request });
      if (res.status !== 200) return null;
      const state = ((await res.json().catch(() => null)) as { state?: string } | null)?.state;
      if (state === "declined") return { message: MESSAGES.notNow };
      if (state === "mismatch") return { message: MESSAGES.mismatch };
      if (state === "expired") return { message: MESSAGES.timedOut };
      if (state === "failed") return { message: MESSAGES.cannotShow, advanced: true };
      return null;
    } catch {
      return null;
    }
  }

  /** Serve no longer knows the request: the other page may have just collected the token. */
  private async gone(rec: PairingRecord, before: string | null): Promise<void> {
    if (await this.stored(rec.request)) await this.cleared(rec, 5000);
    if (this.superseded(rec)) return;
    const token = await this.d.tokens.get();
    if (token !== null && token !== before) return this.onView({ kind: "connected" });
    return this.end(rec, MESSAGES.interrupted);
  }

  private async end(rec: PairingRecord, message: string, advanced = false): Promise<void> {
    await this.d.session.remove(keyOf(rec.request));
    if (this.superseded(rec)) return;
    this.current = null;
    this.onView({ kind: "error", message, ...(advanced ? { advanced } : {}) });
  }

  /** Waits, up to `ms`, for the request's record to go, or for the loop to be superseded. */
  private cleared(rec: PairingRecord, ms: number): Promise<void> {
    return new Promise((resolve) => {
      let stop = () => {};
      const done = () => (clearTimeout(timer), stop(), resolve());
      const timer = setTimeout(done, ms);
      stop = this.d.watch(PAIRING_PREFIX, () => {
        if (this.superseded(rec)) return done();
        void this.stored(rec.request).then((r) => r || done());
      });
    });
  }

  private async stored(request: string): Promise<PairingRecord | null> {
    const v = (await this.d.session.get(keyOf(request)))[keyOf(request)];
    return isRecord(v, this.d.server) ? v : null;
  }

  /** The newest request in flight for this server; expired ones are forgotten. */
  private async latest(): Promise<PairingRecord | null> {
    const keys = (await this.d.session.getKeys()).filter((k) => k.startsWith(PAIRING_PREFIX));
    if (!keys.length) return null;
    const found = await this.d.session.get(keys);
    const live: PairingRecord[] = [];
    const dead: string[] = [];
    for (const [k, v] of Object.entries(found)) {
      if ((v as PairingRecord | null)?.server !== this.d.server) continue; // another server's: not this page's to touch
      if (isRecord(v, this.d.server) && k === keyOf(v.request) && v.expires > this.now()) live.push(v);
      else dead.push(k); // expired, or malformed
    }
    if (dead.length) await this.d.session.remove(dead);
    return live.sort((a, b) => b.expires - a.expires)[0] ?? null;
  }

  private post(path: string, body: object): Promise<Response> {
    return this.d.fetch(new URL(path, this.d.server), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(CALL_TIMEOUT_MS) });
  }
}
