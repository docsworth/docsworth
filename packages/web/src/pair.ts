// Connect, for a browser that has no token yet: the tab asks this server to pair (POST /pair),
// the server shows a native dialog, and the person clicks Allow in it. The tab polls until the
// server hands the token over, once, to whoever holds the request's id: this tab. It's the
// extension's pairing, from the server's own page. The request lives in this page only; leaving
// the page cancels it. The server's answer still carries a code, for extensions built before the
// dialog lost its field: this page ignores it.

const REQUEST = /^[A-Za-z0-9_-]{22}$/;
const TOKEN = /^[A-Za-z0-9_-]{43}$/;

export const PAIR_MESSAGES = {
  notRunning: "Docsworth isn't answering here. Is it running? `docsworth service status` says.",
  notNow: "Not connected: the Docsworth dialog was answered Not now, which Return and Escape also do. Click Connect, then click Allow.",
  timedOut: "The Docsworth dialog timed out. It may have been behind a full-screen window or on another desktop.",
  interrupted: "The connection request was interrupted. Click Connect to try again.",
  cannotShow: "This computer can't show Docsworth's dialog. Run `docsworth open` in a terminal, or paste a link below.",
  busy: "A Docsworth dialog is already open. Click Not now there, then Connect again.",
  paused: (seconds: number) => `Connecting is paused for ${Math.max(1, Math.ceil(seconds / 60))} minutes after several tries. You can still run \`docsworth open\`, or paste a link below.`,
  garbled: "Docsworth gave an answer this page doesn't understand.",
  /** Any other answer: only its status, never what it said. */
  other: (status: number) => `Docsworth answered ${status}. Click Connect to try again.`,
};

export type PairView = { kind: "idle" } | { kind: "starting" } | { kind: "waiting" } | { kind: "error"; message: string };

export interface PairDeps {
  fetch: typeof fetch;
  onView: (v: PairView) => void;
  onToken: (token: string) => void;
  sleep?: (ms: number) => Promise<void>;
  pollMs?: number;
  now?: () => number;
}

const json = (body: unknown): RequestInit => ({ method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

export class WebConnector {
  /** The request this page follows; a poll for any other is over. */
  private request: string | null = null;
  /** Each connect, cancel and stop counts one: a reply to an earlier attempt is no longer wanted. */
  private attempt = 0;
  private busy = false;
  private stopped = false;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly now: () => number;

  constructor(private readonly d: PairDeps) {
    this.sleep = d.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.now = d.now ?? Date.now;
  }

  /**
   * Asks to pair. The default fetch mode ("cors") is kept on purpose: under this page's
   * no-referrer policy, other modes send `Origin: null`, and the pairing routes let in only a
   * request naming this server as its Origin. Connect again replaces the request in flight.
   */
  async connect(): Promise<void> {
    if (this.busy || this.stopped) return;
    this.busy = true;
    const mine = ++this.attempt;
    // Connect again replaces this one; serve keeps it if it refuses the replacement (but the pause).
    const prior = this.request;
    const back = () => this.d.onView({ kind: "waiting" });
    try {
      this.d.onView({ kind: "starting" });
      let res: Response;
      try {
        res = await this.d.fetch("/pair", json(prior ? { replaces: prior } : {}));
      } catch {
        if (mine === this.attempt && prior && this.request === prior) return back();
        return this.d.onView({ kind: "error", message: PAIR_MESSAGES.notRunning });
      }
      const body = (await res.json().catch(() => null)) as { request?: unknown; expires_in?: unknown; retry_after?: unknown; error?: { code?: string } } | null;
      if (res.status === 201) {
        const request = String(body?.request);
        // Cancelled, or the page left, while serve was asking: that request's dialog goes too.
        if (mine !== this.attempt) {
          if (REQUEST.test(request)) this.cancelRequest(request);
          return;
        }
        if (!REQUEST.test(request)) return this.d.onView({ kind: "error", message: PAIR_MESSAGES.garbled });
        this.request = request;
        this.d.onView({ kind: "waiting" });
        void this.poll(request, this.now() + (Number(body?.expires_in) || 120) * 1000);
        return;
      }
      if (mine !== this.attempt) return;
      if (res.status === 429 && body?.error?.code === "too_soon") {
        this.request = null; // a replacement that tripped the pause: serve ended the one it replaced
        return this.d.onView({ kind: "error", message: PAIR_MESSAGES.paused(Number(body.retry_after) || 600) });
      }
      // Any other refusal leaves the request it would have replaced as serve has it: still
      // pending, so it's still followed (and cancellable), and still waited on.
      if (prior && this.request === prior) return back();
      this.request = null;
      if (res.status === 429) return this.d.onView({ kind: "error", message: PAIR_MESSAGES.busy });
      if (res.status === 503) return this.d.onView({ kind: "error", message: PAIR_MESSAGES.cannotShow });
      return this.d.onView({ kind: "error", message: PAIR_MESSAGES.other(res.status) });
    } finally {
      this.busy = false;
    }
  }

  /** Cancels the request in flight, if any, and one still being asked for. */
  async cancel(): Promise<void> {
    this.attempt++;
    const request = this.request;
    this.request = null;
    this.d.onView({ kind: "idle" });
    if (request) await this.cancelRequest(request);
  }

  /** The page is going: stop polling and cancel what's in flight, or still being asked for. */
  stop(): void {
    this.stopped = true;
    this.attempt++;
    const request = this.request;
    this.request = null;
    if (request) void this.cancelRequest(request);
  }

  private cancelRequest(request: string): Promise<void> {
    return this.d.fetch("/pair/cancel", { ...json({ request }), keepalive: true }).then(
      () => undefined,
      () => undefined,
    );
  }

  private over(request: string): boolean {
    return this.stopped || this.request !== request;
  }

  private end(request: string, message: string): void {
    if (this.over(request)) return;
    this.request = null;
    this.d.onView({ kind: "error", message });
  }

  private async poll(request: string, expires: number): Promise<void> {
    while (!this.over(request)) {
      await this.sleep(this.d.pollMs ?? 1000);
      if (this.over(request)) return;
      let res: Response;
      try {
        res = await this.d.fetch("/pair/status", json({ request }));
      } catch {
        if (this.now() < expires) continue; // the server may be back in a moment
        return this.end(request, PAIR_MESSAGES.interrupted);
      }
      if (this.over(request)) return;
      if (res.status === 404) return this.end(request, PAIR_MESSAGES.interrupted);
      if (res.status !== 200) {
        if (this.now() < expires) continue;
        return this.end(request, PAIR_MESSAGES.interrupted);
      }
      const body = (await res.json().catch(() => null)) as { state?: string; token?: unknown } | null;
      if (this.over(request)) return;
      switch (body?.state) {
        case "pending":
          continue;
        case "approved":
          if (typeof body.token !== "string" || !TOKEN.test(body.token)) return this.end(request, PAIR_MESSAGES.garbled);
          this.request = null;
          return this.d.onToken(body.token);
        case "declined":
          return this.end(request, PAIR_MESSAGES.notNow);
        case "expired":
          return this.end(request, PAIR_MESSAGES.timedOut);
        case "failed":
          return this.end(request, PAIR_MESSAGES.cannotShow);
        case "cancelled":
          return this.end(request, PAIR_MESSAGES.interrupted);
        default:
          return this.end(request, PAIR_MESSAGES.garbled);
      }
    }
  }
}
