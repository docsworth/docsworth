import { createHmac, randomBytes as nodeRandomBytes } from "node:crypto";
import { type Ask, dialogScript, type DialogOutcome, outcome, type Requester } from "./dialog.js";

// Pairing the browser extension, or a tab of the web app, with `docsworth serve`, without
// HTTP: the requests, their states and lifetimes, and the limits. The requester asks; serve
// shows a native dialog; only a person clicking Allow in it approves, and then the requester,
// and only it, collects the token once. The request id is what only the requester knows.

export const CODE_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789"; // no 0, 1, I, L or O
export const REQUEST_ID = /^[A-Za-z0-9_-]{22}$/; // 16 random bytes
export const NONCE = /^[A-Za-z0-9_-]{43}$/; // 32 bytes

/** How long the extension may wait for the person; the dialog gives up then. */
export const REQUEST_TTL_S = 120;
const KILL_MS = 125_000; // a dialog still running after this is killed: the request failed
const KEEP_MS = 120_000; // an end state is answered for this long after it was reached
const UNCLAIMED_MS = 120_000; // an approval nobody collects expires
const PAUSE_MS = 10 * 60_000;
const PAUSE_AFTER = 3; // ends without approval, in a row

export type EndState = "declined" | "cancelled" | "expired" | "failed";
export type PairState = "pending" | "approved" | EndState;
/** What the audit log records. `requested` and `claimed` are the routes' to record. */
export type PairStep = EndState | "approved" | "paused";

export type CreateResult =
  | { kind: "created"; request: string; code: string }
  | { kind: "busy" }
  | { kind: "paused"; retryAfter: number }
  | { kind: "cannot_open" }
  | { kind: "audit_failed" };

export interface PairingOptions {
  token: string;
  /** What the dialog names: one repo's label, or (the service) each repo's name. */
  label: string | (() => readonly string[]);
  /** The port serve is bound to, known only once it listens. */
  port: () => number;
  /** Shows the dialog; absent where there's none (off macOS), and pairing is then refused. */
  ask?: Ask;
  /** Each transition after `requested`, once. */
  onStep?: (step: PairStep, claimedOrigin: string) => void;
  clock?: () => number;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (t: unknown) => void;
  random?: (n: number) => Buffer;
}

interface Entry {
  state: PairState;
  origin: string;
  /** When it reached its current state. */
  at: number;
  kill?: () => void;
  timer?: unknown;
}

/** HMAC-SHA256, keyed with the token, over a nonce and the address serve answers at. */
export function proof(token: string, port: number, nonce: string): string {
  return createHmac("sha256", token).update(`docsworth-serve-proof:v1:127.0.0.1:${port}:${nonce}`).digest("base64url");
}

export class Pairings {
  private readonly entries = new Map<string, Entry>();
  private reserved = false;
  private closed = false;
  private misses = 0;
  private pausedUntil = 0;
  private readonly clock: () => number;
  private readonly setTimer: (fn: () => void, ms: number) => unknown;
  private readonly clearTimer: (t: unknown) => void;
  private readonly random: (n: number) => Buffer;

  constructor(private readonly opts: PairingOptions) {
    this.clock = opts.clock ?? Date.now;
    this.setTimer =
      opts.setTimer ??
      ((fn, ms) => {
        const t = setTimeout(fn, ms);
        t.unref();
        return t;
      });
    this.clearTimer = opts.clearTimer ?? ((t) => clearTimeout(t as NodeJS.Timeout));
    this.random = opts.random ?? nodeRandomBytes;
  }

  /**
   * Starts a request, or says why not. Decided synchronously first; then the slot is
   * reserved while `onRequested` (the audit log) is awaited, so a second request meanwhile
   * is busy; only then is a replaced request cancelled and the dialog shown. `requester` is
   * what the dialog names as asking, from the Origin the request claimed.
   */
  async create(claimedOrigin: string, requester: Requester, replaces: string | undefined, onRequested: () => Promise<void>): Promise<CreateResult> {
    this.sweep();
    if (!this.opts.ask || this.closed) return { kind: "cannot_open" }; // closed: serve is stopping
    const paused = this.paused();
    if (paused) return paused;
    if (this.reserved) return { kind: "busy" };
    const pending = this.pendingId();
    const replacing = pending !== undefined && replaces === pending;
    if (pending !== undefined && !replacing) return { kind: "busy" };
    if (replacing && this.misses + 1 >= PAUSE_AFTER) {
      this.end(pending, "cancelled"); // the third end in a row: it trips the pause
      return this.paused() ?? { kind: "busy" };
    }

    this.reserved = true;
    try {
      await onRequested();
    } catch {
      return { kind: "audit_failed" }; // nothing changed: a replaced request is still pending
    } finally {
      this.reserved = false;
    }

    if (this.closed) return { kind: "cannot_open" }; // serve stopped while the request was being recorded
    if (replacing) this.end(pending, "cancelled");
    // Rarely, `requested` is recorded and the request then refused: when the replaced dialog
    // was answered, as the third miss, while the audit write was in flight. The log then
    // holds a request that never showed a dialog, never one that showed a dialog unrecorded.
    const stillPaused = this.paused();
    if (stillPaused) return stillPaused;
    if (this.pendingId() !== undefined) return { kind: "busy" };

    const request = this.random(16).toString("base64url");
    // Checked by no one: the dialog has no field. It is still sent so an extension built before
    // that (which shows it and requires one) still pairs. Drop it once no such build is around.
    const code = this.code();
    const entry: Entry = { state: "pending", origin: claimedOrigin, at: this.clock() };
    this.entries.set(request, entry);
    let run: ReturnType<Ask>;
    try {
      const label = this.opts.label;
      run = this.opts.ask(dialogScript(typeof label === "function" ? label() : label, this.opts.port(), requester));
    } catch {
      this.end(request, "failed");
      return { kind: "created", request, code };
    }
    entry.kill = run.kill;
    entry.timer = this.setTimer(() => this.end(request, "failed"), KILL_MS);
    run.done.then(
      (r) => this.settle(request, outcome(r)),
      () => this.settle(request, "failed"),
    );
    return { kind: "created", request, code };
  }

  /** The request's state; an approval yields the token once, and the request is gone. */
  status(request: string): { state: PairState; token?: string } | undefined {
    const entry = this.find(request);
    if (!entry) return undefined;
    if (entry.state === "approved") {
      this.entries.delete(request); // synchronously, before anything is awaited or written
      this.clearTimer(entry.timer);
      return { state: "approved", token: this.opts.token };
    }
    return { state: entry.state };
  }

  /** Cancels a pending request; answers any other with its state, and never with a token. */
  cancel(request: string): { state: PairState } | undefined {
    const entry = this.find(request);
    if (!entry) return undefined;
    if (entry.state === "pending") this.end(request, "cancelled");
    return { state: entry.state };
  }

  /** Ends every request silently and closes their dialogs: serve is stopping. */
  close(): void {
    this.closed = true;
    for (const entry of this.entries.values()) {
      this.clearTimer(entry.timer);
      if (entry.state === "pending") {
        entry.state = "failed";
        entry.kill?.();
      }
    }
    this.entries.clear();
  }

  private find(request: string): Entry | undefined {
    this.sweep();
    return REQUEST_ID.test(request) ? this.entries.get(request) : undefined;
  }

  private settle(request: string, result: DialogOutcome): void {
    const entry = this.entries.get(request);
    if (entry?.state !== "pending") return; // already ended: the first end wins
    if (result !== "approved") return void this.end(request, result, { kill: false });
    this.clearTimer(entry.timer);
    entry.state = "approved";
    entry.at = this.clock();
    entry.kill = undefined;
    this.misses = 0;
    this.opts.onStep?.("approved", entry.origin);
    entry.timer = this.setTimer(() => {
      if (entry.state !== "approved") return;
      entry.state = "expired"; // never collected; it doesn't count toward the pause
      entry.at = this.clock();
      this.opts.onStep?.("expired", entry.origin);
    }, UNCLAIMED_MS);
  }

  /** Ends a pending request: state first, then the audit step and the count, then the dialog. */
  private end(request: string, state: EndState, opts: { kill?: boolean } = {}): void {
    const entry = this.entries.get(request);
    if (entry?.state !== "pending") return;
    entry.state = state;
    entry.at = this.clock();
    this.clearTimer(entry.timer);
    this.opts.onStep?.(state, entry.origin);
    if (++this.misses >= PAUSE_AFTER) {
      this.pausedUntil = this.clock() + PAUSE_MS;
      this.opts.onStep?.("paused", entry.origin);
    }
    if (opts.kill !== false) entry.kill?.();
    entry.kill = undefined;
  }

  private paused(): CreateResult | undefined {
    if (!this.pausedUntil) return undefined;
    const left = this.pausedUntil - this.clock();
    if (left > 0) return { kind: "paused", retryAfter: Math.ceil(left / 1000) };
    this.pausedUntil = 0; // the pause is over, and so is the count
    this.misses = 0;
    return undefined;
  }

  private pendingId(): string | undefined {
    for (const [id, e] of this.entries) if (e.state === "pending") return id;
    return undefined;
  }

  /** Forgets end states after they've been answered for a while. */
  private sweep(): void {
    const now = this.clock();
    for (const [id, e] of this.entries) if (e.state !== "pending" && e.state !== "approved" && now - e.at >= KEEP_MS) this.entries.delete(id);
  }

  private code(): string {
    let code = "";
    while (code.length < 4)
      for (const b of this.random(8)) {
        if (b < 248 && code.length < 4) code += CODE_ALPHABET[b % CODE_ALPHABET.length]; // 248 = 8 × 31: no bias
      }
    return code;
  }
}
