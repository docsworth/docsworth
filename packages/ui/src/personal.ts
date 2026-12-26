// What this browser remembers of someone's pages: the last ones opened, the starred, and the
// watched; and which comments it has shown them, so "For you" lists only what's new. It outlives the tab,
// so it holds page ids, for a watched page the version last opened here, and for a comment an opaque
// mark, never a title or any page text: titles come from the server as they're shown (`ui_titles`),
// where a page the reader can't see any more is simply absent. One entry per repository, and per
// person on a team server; Disconnect forgets them all.

import { useEffect, useState } from "preact/hooks";
import { appRepo } from "./base.js";
import { fingerprint } from "./drafts.js";

export const PERSONAL_PREFIX = "docsworth.personal:";
const MAX_RECENT = 20;
/** Of starred and of watched pages each: the most ids one `ui_titles` takes (core's MAX_TITLE_IDS). */
const MAX_KEPT = 100;
/** Of comments shown: more than one answer of `ui_for_you` can hold. */
const MAX_SEEN = 2000;

export interface Personal {
  /** The last opened first. */
  recent: readonly string[];
  /** Newest first, as the watched: past the limit, the oldest goes. */
  starred: readonly string[];
  /** Each watched page, with the version of it last opened here ("" when the server gave none). */
  watched: ReadonlyMap<string, string>;
  /** The marks (`PageComment.mark`) of comments shown here, the last shown first. */
  seen: readonly string[];
}

const ID = /^[a-z0-9][a-z0-9-]{0,199}$/;
/** A git blob's id, or a hash as long: never text. */
const VERSION = /^(?:[0-9a-f]{40}|[0-9a-f]{64})?$/;
const MARK = /^[0-9a-f]{16}$/;
const isId = (v: unknown): v is string => typeof v === "string" && ID.test(v);
const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);

/** What an entry holds. Whatever isn't ours, or isn't an id, reads as not there. */
export function parsePersonal(raw: string | null): Personal {
  let v: Partial<Record<"v" | "recent" | "starred" | "watched" | "seen", unknown>> = {};
  try {
    v = (JSON.parse(raw ?? "null") as typeof v | null) ?? {};
  } catch {
    /* junk: nothing's kept */
  }
  if (v.v !== 1) v = {};
  const ids = (xs: unknown, max: number) => [...new Set(list(xs).filter(isId))].slice(0, max);
  const pairs = list(v.watched).filter((p): p is [string, string] => Array.isArray(p) && isId(p[0]) && typeof p[1] === "string" && VERSION.test(p[1]));
  return { recent: ids(v.recent, MAX_RECENT), starred: ids(v.starred, MAX_KEPT), watched: new Map(pairs.slice(0, MAX_KEPT)), seen: [...new Set(list(v.seen).filter((m): m is string => typeof m === "string" && MARK.test(m)))].slice(0, MAX_SEEN) };
}

const first = (id: string, ids: readonly string[], max: number) => [id, ...ids.filter((x) => x !== id)].slice(0, max);

/** `id` was opened, showing `version`: the most recent page, and seen, if it's watched. */
export const opened = (id: string, version = "") => (p: Personal): Personal => ({
  ...p,
  recent: first(id, p.recent, MAX_RECENT),
  // In its place: opening a watched page doesn't make it the newest watched.
  watched: p.watched.has(id) ? new Map([...p.watched].map(([k, v]) => [k, k === id ? version : v])) : p.watched,
});

export const star = (id: string, on: boolean) => (p: Personal): Personal => ({ ...p, starred: on ? first(id, p.starred, MAX_KEPT) : p.starred.filter((x) => x !== id) });

/** Watches `id` from `version` on, or stops. */
export const watch = (id: string, on: boolean, version = "") => (p: Personal): Personal => {
  const rest = [...p.watched].filter(([k]) => k !== id);
  return { ...p, watched: new Map(on ? [[id, version] as const, ...rest].slice(0, MAX_KEPT) : rest) };
};

/**
 * The comments of `marks` were shown. The oldest shown go past the limit; ones shown again are among the
 * newest, without a write each time.
 */
export const shown = (marks: readonly string[]) => (p: Personal): Personal => {
  const newer = new Set(p.seen.slice(0, MAX_SEEN / 2));
  return marks.every((m) => newer.has(m)) ? p : { ...p, seen: [...new Set([...marks, ...p.seen])].slice(0, MAX_SEEN) };
};

/** Where a tab's lists are kept, from whoever holds its token (the web app's booter). */
export interface PersonalPlace {
  storage: Pick<Storage, "getItem" | "setItem">;
  /** The server they're for, where its URL names no repository: `serve <dir>`'s token, each folder's own. */
  token: string;
  /**
   * Whether this browser holds a token: after a Disconnect, a tab yet to hear of it writes nothing
   * back, and a browser that couldn't keep the token keeps no lists either.
   */
  connected: () => boolean;
}

/** `person`: their GitHub account id on a team server, "" where the server answers one person. */
export const personalKey = (token: string, person: number | "") => `${PERSONAL_PREFIX}${appRepo() ?? `~${fingerprint(token)}`}:${person}`;

/** Forgets every repository's and person's lists: a Disconnect. */
export function forgetPersonal(storage: Pick<Storage, "length" | "key" | "removeItem">): void {
  try {
    const keys = Array.from({ length: storage.length }, (_, i) => storage.key(i)).filter((k) => k?.startsWith(PERSONAL_PREFIX));
    for (const k of keys) storage.removeItem(k!);
  } catch {
    /* storage blocked: nothing was kept */
  }
}

/** A tab's view of the lists, and how it changes them. */
export interface Mine extends Personal {
  change: (to: (now: Personal) => Personal) => void;
}

/**
 * The lists kept at `place` for `person`; null while the person isn't known, and where nothing is
 * kept. The storage is the one copy, read as they're shown and again before each change, so tabs
 * never undo each other's.
 */
export function usePersonal(place: PersonalPlace | undefined, person: number | "" | null): Mine | null {
  const [, redraw] = useState(0);
  const key = place && person !== null ? personalKey(place.token, person) : null;
  useEffect(() => {
    if (key === null) return;
    // Another tab changed them (or cleared the storage: a null key).
    const onStorage = (e: StorageEvent) => (e.key === key || e.key === null) && redraw((n) => n + 1);
    addEventListener("storage", onStorage);
    return () => removeEventListener("storage", onStorage);
  }, [key]);
  if (!place || key === null || !place.connected()) return null;
  const read = () => {
    try {
      return place.storage.getItem(key);
    } catch {
      return null;
    }
  };
  return {
    ...parsePersonal(read()),
    change: (to) => {
      const raw = read();
      const was = parsePersonal(raw);
      const next = to(was);
      if (next === was) return;
      const text = JSON.stringify({ v: 1, ...next, watched: [...next.watched] });
      if (text === raw || !place.connected()) return;
      try {
        place.storage.setItem(key, text);
      } catch {
        /* storage full or blocked: it isn't kept */
      }
      redraw((n) => n + 1);
    },
  };
}
