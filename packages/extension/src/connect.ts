import { SERVE_TOKEN_RE } from "@docsworth/ui/link";
import type { FromBrowser } from "./from-browser.js";
import { keptOrigin, PAIRED, PAIRING_PREFIX } from "./settings.js";
import type { StorageLike } from "./storage.js";
import type { TokenStore } from "./token-store.js";

// Connecting the extension. In an extension that keeps no token, Connect first asks the web app
// in this browser for its connection (from-browser.ts): one click, no dialog. Otherwise, or when
// that gives nothing, Connect asks serve to pair, serve shows a native dialog, the
// person clicks Allow in it, and this polls until serve hands the token over. Each request in
// flight is kept in storage.session (trusted contexts only) under its own key, `pairing:<id>`,
// so removing one can never remove another. Both the options page and the side panel follow
// the newest one, so they wait on the same request, and either can cancel it. Serve's answer
// still carries a code, for extensions built before the dialog lost its field: this ignores it.

const REQUEST = /^[A-Za-z0-9_-]{22}$/;
/** Why an attempt was aborted: the person cancelled it, or the page went. */
const CANCELLED = "cancelled";
const STOPPED = "stopped";

export const MESSAGES = {
  notRunning: "Docsworth isn't running on this computer.",
  notNow: "Not connected: the Docsworth dialog was answered Not now, which Return and Escape also do. Click Connect, then click Allow.",
  timedOut: "The Docsworth dialog timed out. It may have been behind a full-screen window or on another desktop.",
  interrupted: "The connection request was interrupted. Click Connect to try again.",
  cannotShow: "This computer can't show Docsworth's dialog. Paste the link docsworth serve printed, under Advanced.",
  busy: "A Docsworth dialog is already open. Click Not now there, then Connect again.",
  paused: (seconds: number) => `Connecting is paused for ${Math.max(1, Math.ceil(seconds / 60))} minutes after several tries. You can still paste the link under Advanced.`,
  garbled: "Docsworth gave an answer this extension doesn't understand.",
  /** Any other answer. Only the status: what answers on the port may not be Docsworth, so its words are never shown. */
  other: (status: number) => `Docsworth answered ${status}. Click Connect to try again.`,
  forbidden: "This Docsworth doesn't answer this extension's id. A development build needs docsworth serve --allow-extension, under Advanced.",
  /** A save refused: the token store changed after the page acted (a connection or Disconnect since, here or in another page), and nothing was kept or forgotten. */
  changed: "The extension's connection changed meanwhile, so nothing was changed here. Try again if you still want to.",
};

/** How long any call to serve may take: a listener that never answers is one that isn't serve. */
const CALL_TIMEOUT_MS = 10_000;

export type PairingRecord = { server: string; request: string; expires: number };

export type ConnectView =
  | { kind: "idle" }
  | { kind: "starting" }
  | { kind: "waiting"; port: string }
  | { kind: "connected" }
  | { kind: "error"; message: string; advanced?: boolean };

export interface ConnectDeps {
  server: string;
  fetch: typeof fetch;
  session: StorageLike;
  tokens: TokenStore;
  /** Calls back when any key starting with `prefix` changes in storage.session; returns an unsubscribe. */
  watch: (prefix: string, cb: () => void) => () => void;
  /** Asks the web app in this browser for its token (from-browser.ts). Without it, Connect only pairs. */
  fromBrowser?: (signal: AbortSignal) => Promise<FromBrowser>;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  pollMs?: number;
}

const portOf = (server: string) => new URL(server).port || "80";
const keyOf = (request: string) => `${PAIRING_PREFIX}${request}`;
const waiting = (rec: PairingRecord): ConnectView => ({ kind: "waiting", port: portOf(rec.server) });

function isRecord(v: unknown, server: string): v is PairingRecord {
  const r = v as PairingRecord | null;
  return !!r && r.server === server && REQUEST.test(String(r.request)) && typeof r.expires === "number";
}

export class Connector {
  private inFlight = false;
  /** The request this page follows; a loop for any other is superseded. */
  private current: string | null = null;
  /** Requests this page asked for and is cancelling: never followed, even while still stored. */
  private readonly dropped = new Set<string>();
  private stopped = false;
  /**
   * Each Connect click's attempt: Cancel and stop() abort it, so a hand-off still waiting keeps
   * nothing. Cancel's reason is CANCELLED: a dialog it was about to start is cancelled too. The
   * page going leaves a dialog already asked for to the other page, which follows it.
   */
  private attempt: AbortController | null = null;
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
    if (!rec || this.current === rec.request || this.dropped.has(rec.request) || this.stopped) return;
    this.current = rec.request;
    this.onView(waiting(rec));
    // The store as this page finds it as it begins to follow: what the dialog gives is kept only over it.
    const seen = await this.d.tokens.snapshot();
    void this.poll(rec, seen.token, seen.generation);
  }

  /** On opening the page: picks up a request already in flight. */
  resume(): Promise<void> {
    return this.follow();
  }

  async connect(): Promise<void> {
    if (this.inFlight || this.stopped) return; // a second click while the first is still asking
    this.inFlight = true;
    const attempt = new AbortController();
    this.attempt = attempt;
    /** This click still counts: not cancelled, not replaced, the page not gone. */
    const live = () => !this.stopped && !attempt.signal.aborted && this.attempt === attempt;
    try {
      this.onView({ kind: "starting" });
      // The store as this click finds it: whatever the click keeps, it keeps only if nobody
      // connected or disconnected since (another page's Disconnect, connection or team join).
      const seen = await this.d.tokens.snapshot();
      if (!live()) return;
      // The browser first, only with no token kept: opening the server's address then could hand
      // the browser's token to whatever answers there, and a token kept can only be proved.
      // `generation` is the store's when it was asked: a change since means this click keeps
      // nothing and starts no dialog.
      let generation: number | null = null;
      if (this.d.fromBrowser && seen.token === null) {
        generation = seen.generation;
        const got = await this.d.fromBrowser(attempt.signal);
        if (!live()) return;
        if (got === "unreachable") return this.onView({ kind: "error", message: MESSAGES.notRunning });
        if (got !== null) return await this.handedOver(got, generation, live);
      }
      const before = await this.d.tokens.get();
      const prior = await this.latest(); // read only now: a hand-off can take seconds
      // Right before asking for a dialog, with no await after these: with a hand-off behind it,
      // nobody connected or disconnected since it was asked; and this click still counts (not
      // cancelled, the page not gone).
      if (generation !== null && !(await this.unchanged(generation))) return live() ? this.onView({ kind: "idle" }) : undefined;
      if (!live()) return;
      let res: Response;
      try {
        res = await this.post("/pair", prior ? { replaces: prior.request } : {});
      } catch {
        return this.onView({ kind: "error", message: MESSAGES.notRunning });
      }
      const body = (await res.json().catch(() => null)) as { request?: unknown; expires_in?: unknown; retry_after?: unknown; error?: { code?: string } } | null;
      if (res.status === 201) {
        const rec = { server: this.d.server, request: String(body?.request), expires: this.now() + (Number(body?.expires_in) || 120) * 1000 };
        if (!isRecord(rec, this.d.server)) return this.onView({ kind: "error", message: MESSAGES.garbled });
        this.current = rec.request; // the prior request's loop is superseded from here on
        await this.d.session.set({ [keyOf(rec.request)]: rec });
        if (prior) await this.d.session.remove(keyOf(prior.request)); // serve cancelled it
        // Stored first, then checked: a Cancel, or another page's Disconnect, after this finds the
        // record and cancels it; one before is seen here, and the dialog is closed. The store is
        // read first, then Cancel checked, with no await between that and what follows.
        const moved = generation !== null && !(await this.unchanged(generation));
        if (moved || attempt.signal.reason === CANCELLED) {
          this.dropped.add(rec.request); // follow() may have found it stored meanwhile
          if (this.current === rec.request) this.current = null;
          await this.d.session.remove(keyOf(rec.request));
          await this.post("/pair/cancel", { request: rec.request }).catch(() => undefined);
          if (live()) this.onView({ kind: "idle" });
          return;
        }
        this.onView(waiting(rec));
        void this.poll(rec, before, seen.generation);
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
      // Any other refusal leaves the prior request as serve has it: wait on it again.
      if (prior && (await this.latest())?.request === prior.request) return this.onView(waiting(prior));
      return this.onView({ kind: "error", message: MESSAGES.other(res.status) });
    } finally {
      this.inFlight = false;
    }
  }

  async cancel(): Promise<void> {
    this.attempt?.abort(CANCELLED); // a hand-off still waiting ends, keeping nothing; a dialog being asked for is cancelled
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
    this.attempt?.abort(STOPPED);
    this.unwatch();
  }

  /** Whether the token store's generation is still `generation`: nobody connected or disconnected since. */
  private async unchanged(generation: number): Promise<boolean> {
    return (await this.d.tokens.snapshot()).generation === generation;
  }

  /**
   * The browser handed over a token the server proved. A dialog still waiting (Connect again while
   * it showed) is closed first, since the panel reloads once the token is kept. The token is kept
   * only if the store's generation is the one read at the click, in one transaction (setIf), and
   * then the marker open pages start over on.
   */
  private async handedOver(token: string, generation: number, live: () => boolean): Promise<void> {
    const prior = await this.latest();
    if (prior) {
      if (this.current === prior.request) this.current = null;
      await this.d.session.remove(keyOf(prior.request));
      await this.post("/pair/cancel", { request: prior.request }).catch(() => undefined);
    }
    if (!live()) return;
    if (!(await this.d.tokens.setIf(generation, token))) {
      if (live()) this.onView({ kind: "idle" });
      return;
    }
    // Cancelled, or the page gone, while it saved: undone, unless something came after it.
    if (!live()) return void (await this.d.tokens.clearIf(generation + 1));
    await this.d.session.set({ [PAIRED]: this.now() });
    // The same while the marker was written: undone, and the marker moved again, so open pages
    // start over once more, not connected. No await is left after this before Connected.
    if (!live()) {
      if (await this.d.tokens.clearIf(generation + 1)) await this.d.session.set({ [PAIRED]: this.now() });
      return;
    }
    this.onView({ kind: "connected" });
  }

  private superseded(rec: PairingRecord): boolean {
    return this.stopped || this.current !== rec.request;
  }

  /** `before` and `generation`: the store as this page read it when it asked for the dialog, or began to follow it. */
  private async poll(rec: PairingRecord, before: string | null, generation: number): Promise<void> {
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
          if (typeof body.token !== "string" || !SERVE_TOKEN_RE.test(body.token)) return this.end(rec, MESSAGES.garbled);
          // Kept only over what this page read, in one transaction (setIf), and never over a team's
          // token: another page joined a team's server, and a person's token is revoked only where
          // it's known. Serve's token is then dropped: it's serve's one, nobody's own to revoke.
          if (keptOrigin(before) !== null || !(await this.d.tokens.setIf(generation, body.token))) return this.end(rec, MESSAGES.changed);
          // The token first; then the request goes; then the marker panels reload on.
          await this.d.session.remove(keyOf(rec.request));
          await this.d.session.set({ [PAIRED]: this.now() });
          if (!this.stopped) this.onView({ kind: "connected" });
          return;
        }
        case "declined":
          return this.end(rec, MESSAGES.notNow);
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
