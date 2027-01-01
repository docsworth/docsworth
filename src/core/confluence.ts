import { z } from "zod";
import type { FetchLike } from "./github.js";
import { ImportError } from "./import-pages.js";
import { insecureUrl, urlForError } from "./url.js";

// Confluence Cloud, read: every request `docsworth import confluence:…` sends is a GET sent by `send`
// here. The credentials go to CONFLUENCE_BASE_URL's origin and nowhere else. So no address that
// Confluence answers with is asked as it stands: a paging link gives its cursor, and a download's
// redirect is followed without them.

export interface Credentials {
  baseUrl: string;
  email: string;
  token: string;
}

const VARIABLES = ["CONFLUENCE_BASE_URL", "CONFLUENCE_EMAIL", "CONFLUENCE_API_TOKEN"] as const;

/** The credentials, from the environment only: an argument is in the shell's history and in every process list. */
export function confluenceCredentials(env: NodeJS.ProcessEnv = process.env): Credentials {
  const missing = VARIABLES.filter((v) => !env[v]?.trim());
  if (missing.length) throw new ImportError(`set ${missing.join(", ")} to read from Confluence: the site's address, like https://acme.atlassian.net, an account's email, and its API token (id.atlassian.com, Security)`);
  const [baseUrl, email, token] = VARIABLES.map((v) => env[v]!.trim()) as [string, string, string];
  const why = insecureUrl(baseUrl);
  if (why) throw new ImportError(`CONFLUENCE_BASE_URL (${urlForError(baseUrl)}) ${why}`);
  return { baseUrl, email, token };
}

/** Confluence gave no answer that can be used: what was asked for, and why. `status` is 0 where it gave none at all. */
export class NoAnswer extends Error {
  constructor(
    readonly status: number,
    path: string,
    readonly why: string,
  ) {
    super(`Confluence ${why} (${path})`);
  }
}

export interface ClientOptions {
  fetch?: FetchLike;
  sleep?: (ms: number) => Promise<void>;
}

const ATTEMPTS = 5;
const TIMEOUT_MS = 60_000;
/** The longest wait Confluence can ask for before the import stops and says so. */
const MAX_WAIT_S = 120;
/** The most one answer may hold: a page's text is a few hundred KB at most, and a listing less. */
const MAX_ANSWER = 20 * 1024 * 1024;
const MAX_REDIRECTS = 5;
const MAX_LISTED = 1000;

const Listing = z.object({ results: z.array(z.unknown()), _links: z.object({ next: z.string().optional() }).optional() });

export class Confluence {
  requests = 0;
  private readonly base: string;
  private readonly origin: string;
  private readonly authorization: string;
  private readonly fetch: FetchLike;
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(credentials: Credentials, opts: ClientOptions = {}) {
    const url = new URL(credentials.baseUrl);
    // Its path stays: a scoped token's address is https://api.atlassian.com/ex/confluence/<id>.
    this.base = `${url.origin}${url.pathname.replace(/\/(?:wiki\/?)?$/, "")}`;
    this.origin = url.origin;
    this.authorization = `Basic ${Buffer.from(`${credentials.email}:${credentials.token}`).toString("base64")}`;
    this.fetch = opts.fetch ?? ((u, i) => fetch(u, i));
    this.sleep = opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  }

  /** The site's address for pages where Confluence doesn't say. */
  get web(): string {
    return `${this.base}/wiki`;
  }

  /** What `path` answers, as `shape`; a `NoAnswer` for anything else. `attempts`: how often to ask where it gives no answer or a 5xx; a 429 is always waited for. */
  async get<T>(path: string, shape: z.ZodType<T>, opts: { attempts?: number } = {}): Promise<T> {
    const named = path.replace(/\?.*$/s, "");
    const { status, body, location } = await this.send(`${this.base}${path}`, named, MAX_ANSWER, opts.attempts ?? ATTEMPTS);
    if (status >= 300 && status < 400) throw new NoAnswer(status, named, `sent the request on${location && URL.canParse(location, this.base) ? ` to ${urlForError(new URL(location, this.base).href)}` : ""}, and import sends your credentials only to ${this.origin}`);
    if (status !== 200) throw new NoAnswer(status, named, `answered ${status}`);
    if (!body) throw new NoAnswer(status, named, `answered with more than ${MAX_ANSWER / 1024 / 1024} MiB`);
    let json: unknown;
    try {
      json = JSON.parse(body.toString("utf8"));
    } catch {
      throw new NoAnswer(status, named, "answered with something that isn't JSON");
    }
    const read = shape.safeParse(json);
    if (!read.success) throw new NoAnswer(status, named, `answered in a shape import doesn't know: ${read.error.issues[0]?.path.join(".") || "the whole"}: ${read.error.issues[0]?.message}`);
    return read.data;
  }

  /** Every item of a listing, page after page. */
  async list<T>(path: string, item: z.ZodType<T>): Promise<T[]> {
    const out: T[] = [];
    const seen = new Set<string>();
    for (let cursor = ""; ; ) {
      const answer = await this.get(cursor ? `${path}${path.includes("?") ? "&" : "?"}cursor=${encodeURIComponent(cursor)}` : path, Listing);
      const items = z.array(item).safeParse(answer.results);
      if (!items.success) throw new NoAnswer(200, path.replace(/\?.*$/s, ""), `answered in a shape import doesn't know: ${items.error.issues[0]?.path.join(".")}: ${items.error.issues[0]?.message}`);
      for (const i of items.data) out.push(i);
      const next = answer._links?.next;
      if (!next) return out;
      // Its cursor and nothing else: whatever host it names is never asked.
      cursor = (URL.canParse(next, this.base) && new URL(next, this.base).searchParams.get("cursor")) || "";
      if (!cursor || seen.has(cursor) || seen.size >= MAX_LISTED) throw new NoAnswer(200, path.replace(/\?.*$/s, ""), "answered with a list that doesn't end");
      seen.add(cursor);
    }
  }

  /** An attachment's bytes, or null for one over `max`. Confluence sends the request on to where files are kept. */
  async download(page: string, attachment: string, max: number): Promise<Buffer | null> {
    const named = `/wiki/rest/api/content/${page}/child/attachment/${attachment}/download`;
    let url = `${this.base}${named}`;
    for (let n = 0; n <= MAX_REDIRECTS; n++) {
      const { status, body, location } = await this.send(url, named, max, ATTEMPTS);
      if (status === 200) return body;
      if (status < 300 || status >= 400 || !location) throw new NoAnswer(status, named, `answered ${status}`);
      const next = URL.canParse(location, url) ? new URL(location, url) : null;
      if (!next || (next.protocol !== "https:" && next.origin !== this.origin)) throw new NoAnswer(status, named, "sent the download to an address that isn't https");
      url = next.href;
    }
    throw new NoAnswer(302, named, "sent the download on too many times");
  }

  /**
   * One GET, tried again where it gives no answer, a 429 or a 5xx. `body` is null past `max` bytes. The
   * only place a request is sent from, and the only one that has the credentials.
   */
  private async send(url: string, named: string, max: number, attempts: number): Promise<{ status: number; body: Buffer | null; location: string | null }> {
    const own = new URL(url).origin === this.origin;
    for (let attempt = 1; ; attempt++) {
      this.requests++;
      let why: string;
      let status = 0;
      let wait = 500 * 2 ** (attempt - 1) * (0.8 + Math.random() * 0.4);
      try {
        const res = await this.fetch(url, { method: "GET", redirect: "manual", signal: AbortSignal.timeout(TIMEOUT_MS), headers: { accept: own ? "application/json" : "*/*", ...(own ? { authorization: this.authorization } : {}) } });
        status = res.status;
        if (status === 401 && own)
          throw new ImportError(`Confluence refused the credentials (401): check CONFLUENCE_EMAIL and CONFLUENCE_API_TOKEN, and that the token is for ${this.origin} and hasn't expired`);
        if (status !== 429 && status < 500) return { status, body: await read(res, max), location: res.headers.get("location") };
        why = `answered ${status}`;
        if (status === 429) {
          const asked = retryAfter(res.headers.get("retry-after"));
          if (asked !== null && asked > MAX_WAIT_S) throw new ImportError(`Confluence asks for ${asked} s before the next request, its rate limit: run import again then`);
          if (asked !== null) wait = asked * 1000 + Math.random() * 250;
        }
        await res.body?.cancel();
      } catch (err) {
        if (err instanceof ImportError) throw err;
        status = 0; // it can have begun to answer, and stopped
        // Its code only: what fetch says can quote the request.
        const code = (err as { cause?: { code?: unknown } }).cause?.code;
        why = `gave no answer${typeof code === "string" && /^[A-Z_]{1,40}$/.test(code) ? ` (${code})` : ""}`;
      }
      if (attempt >= (status === 429 ? ATTEMPTS : attempts)) throw new NoAnswer(status, named, why);
      await this.sleep(wait);
    }
  }
}

/** Seconds a `Retry-After` asks for, given as a number or as a date; null if it gives neither. */
function retryAfter(value: string | null): number | null {
  if (!value) return null;
  if (/^\d{1,9}$/.test(value.trim())) return Number(value);
  const at = Date.parse(value);
  return Number.isNaN(at) ? null : Math.max(0, Math.ceil((at - Date.now()) / 1000));
}

/** A response's body, or null, read no further, past `max` bytes. */
async function read(res: Response, max: number): Promise<Buffer | null> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of (res.body ?? []) as AsyncIterable<Uint8Array>) {
    size += chunk.length;
    if (size > max) {
      // Leaving the loop cancels what's left of it.
      return null;
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

/** `fn` of each item, at most `n` at once, in the items' order. The first failure is thrown once the rest have stopped. */
export async function each<T, R>(items: readonly T[], n: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  let failed = false;
  const worker = async () => {
    while (next < items.length && !failed) {
      const i = next++;
      try {
        out[i] = await fn(items[i]!);
      } catch (err) {
        failed = true;
        throw err;
      }
    }
  };
  const ends = await Promise.allSettled(Array.from({ length: Math.min(n, items.length) }, worker));
  for (const e of ends) if (e.status === "rejected") throw e.reason;
  return out;
}
