// Unsent edits, kept so a reload doesn't lose them: in this tab's session storage only, which
// the browser drops with the tab, never in local storage, which outlives it (page text stays out
// of storage that outlasts the tab). One key per screen: an edit's per page, Capture's one.
// Everything is wrapped: where the browser blocks storage, nothing is kept and nothing breaks.

import { appRepo } from "./base.js";

export const DRAFT_PREFIX = "docsworth-draft:";

/** A screen's draft key, with the repo's name under a repo's base: one tab may edit page `x` in two repos. */
export function draftKey(screen: string): string {
  const repo = appRepo();
  return `${DRAFT_PREFIX}${repo ? `${repo}:` : ""}${screen}`;
}

export type DraftStore = Pick<Storage, "getItem" | "setItem" | "removeItem">;

/** A kept draft: what the screen saved, and when. */
export type Kept<T> = T & { v: 1; saved: string };

/** This tab's session storage, or null where the browser blocks it. */
export function tabDrafts(): DraftStore | null {
  try {
    const s = globalThis.sessionStorage;
    s.getItem(DRAFT_PREFIX);
    return s;
  } catch {
    return null;
  }
}

const draftsIn = (storage: Pick<Storage, "length" | "key">): string[] =>
  Array.from({ length: storage.length }, (_, i) => storage.key(i)).filter((k): k is string => Boolean(k?.startsWith(DRAFT_PREFIX)));

/** Removes every draft kept in `storage`: a new token is another server's, or another person's. */
export function forgetDrafts(storage: Pick<Storage, "length" | "key" | "removeItem">): void {
  try {
    for (const k of draftsIn(storage)) storage.removeItem(k);
  } catch {
    /* storage blocked: nothing was kept */
  }
}

/** Whether this tab keeps a draft, of any screen. */
export function hasDrafts(): boolean {
  try {
    return draftsIn(globalThis.sessionStorage).length > 0;
  } catch {
    return false;
  }
}

/**
 * One screen's draft. `save` writes the latest value at most every `delay` ms while saves keep
 * coming (a pause is never waited for, so steady typing is kept too); `flush` writes it now (on
 * pagehide, on unmount). While a PR is being opened the keeper is suspended, so nothing typed or
 * flushed then writes the draft back; `close` (the PR opened, or Cancel) removes it for good, and
 * every save or flush after that does nothing.
 */
export class DraftKeeper<T extends object> {
  private timer: ReturnType<typeof setTimeout> | null = null;
  private pending: T | null = null;
  private state: "open" | "suspended" | "closed" = "open";

  constructor(
    private readonly store: DraftStore,
    readonly key: string,
    private readonly delay = 400,
    private readonly now: () => Date = () => new Date(),
    /** What to keep of a value the storage has no room for. */
    private readonly less: (value: T) => T = (value) => value,
  ) {}

  /** The kept draft, or null for none, or one this version didn't write. */
  read(): Kept<T> | null {
    try {
      const raw = this.store.getItem(this.key);
      const value: unknown = raw ? JSON.parse(raw) : null;
      return value && typeof value === "object" && (value as { v?: unknown }).v === 1 && typeof (value as { saved?: unknown }).saved === "string" ? (value as Kept<T>) : null;
    } catch {
      return null;
    }
  }

  /** Nothing is queued unless the keeper is open: what `suspend` and `close` drop stays dropped. */
  save(value: T): void {
    if (this.state !== "open") return;
    this.pending = value;
    this.timer ??= setTimeout(() => this.flush(), this.delay);
  }

  flush(): void {
    this.cancel();
    const value = this.pending;
    this.pending = null;
    if (!value) return;
    for (const kept of [value, this.less(value)])
      try {
        return this.store.setItem(this.key, JSON.stringify({ ...kept, v: 1, saved: this.now().toISOString() }));
      } catch {
        /* storage blocked or full: less of it, or the draft isn't kept */
      }
  }

  /** Removes the kept draft and anything waiting to be written, and keeps saving after. */
  clear(): void {
    this.cancel();
    this.pending = null;
    this.remove();
  }

  /** Writes nothing until `resume` (a PR is being opened). */
  suspend(): void {
    this.cancel();
    this.pending = null;
    if (this.state === "open") this.state = "suspended";
  }

  resume(): void {
    if (this.state === "suspended") this.state = "open";
  }

  /**
   * The screen is gone: writes what's waiting (or `last`, the screen's latest, which an effect not
   * yet run hadn't saved), and nothing after this writes again. The draft stays for the next visit.
   */
  retire(last?: T | null): void {
    if (last && this.state === "open") this.pending = last;
    this.flush();
    if (this.state !== "closed") this.state = "closed";
  }

  /** Removes the draft for good: nothing after this writes it again. */
  close(): void {
    this.cancel();
    this.pending = null;
    this.state = "closed";
    this.remove();
  }

  private cancel(): void {
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
  }

  private remove(): void {
    try {
      this.store.removeItem(this.key);
    } catch {
      /* storage blocked */
    }
  }
}

/**
 * A short fingerprint of a text (cyrb53, 53 bits, as hex), to tell whether a draft was made from
 * the text shown now without keeping that text.
 */
export function fingerprint(text: string): string {
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 2654435761);
    h2 = Math.imul(h2 ^ c, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return `${text.length}:${(4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(16)}`;
}

/**
 * While `on`, pings every `ms` (10 minutes: a full server may close one quiet for 30), so a screen holding unsent
 * changes keeps its session, and the draft it keeps stays restorable. Returns the cleanup.
 */
export function keepAlive(ping: () => Promise<unknown>, ms = 10 * 60_000): () => void {
  const timer = setInterval(() => void ping().catch(() => undefined), ms);
  return () => clearInterval(timer);
}

/** What to say when a PR can't be opened because the tab's session ended: copy first. */
export const SESSION_ENDED_HINT =
  "This tab's session with the server has ended, so a reload starts a new one, where these changes can't be restored. Copy them first (select all in the editor), then reload.";

/** When a draft was kept, as a person reads it: the time today, else the date and time. */
export function keptAt(saved: string, now = new Date()): string {
  const at = new Date(saved);
  const time = at.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  return at.toDateString() === now.toDateString() ? time : `${at.toLocaleDateString()} ${time}`;
}
