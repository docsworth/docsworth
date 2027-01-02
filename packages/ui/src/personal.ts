// What this browser remembers of someone's pages: the last ones opened, the starred, and the
// watched; which steps of a page they've ticked off as they work through it; and which comments it has shown
// them, so "For you" lists only what's new. It outlives the tab, so it holds page ids, for a watched page the
// version last opened here, for one being worked through a hash of its text and the steps' numbers, and for a
// comment an opaque mark, never a title or any page text: titles come from the server as they're shown
// (`ui_titles`), where a page the reader can't see any more is simply absent. One entry per repository, and
// per person on a team server; Disconnect forgets them all.

import { useEffect, useState } from "preact/hooks";
import { appRepo } from "./base.js";
import { fingerprint } from "./drafts.js";

export const PERSONAL_PREFIX = "docsworth.personal:";
const MAX_RECENT = 20;
/** Of starred and of watched pages each: the most ids one `ui_titles` takes (core's MAX_TITLE_IDS). */
const MAX_KEPT = 100;
/** Of comments shown: more than one answer of `ui_for_you` can hold. */
const MAX_SEEN = 2000;
/** Of pages being worked through, and of a page's steps: more than anyone ticks by hand. */
const MAX_WORKED = 20;
export const MAX_STEPS = 1000;

/** Working through a page, a step at a time. */
export interface Worked {
  /** The text its steps were read from, as this reader was shown it (`fingerprint`): another text's steps are others. */
  mark: string;
  /** Whether its boxes show; stopped, its ticks are kept. */
  on: boolean;
  /** The steps ticked, by number from 0, in order. */
  done: readonly number[];
}

export interface Personal {
  /** The last opened first. */
  recent: readonly string[];
  /** Newest first, as the watched: past the limit, the oldest goes. */
  starred: readonly string[];
  /** Each watched page, with the version of it last opened here ("" when the server gave none). */
  watched: ReadonlyMap<string, string>;
  /** The marks (`PageComment.mark`) of comments shown here, the last shown first. */
  seen: readonly string[];
  /** The pages being worked through, the last touched first. */
  worked: ReadonlyMap<string, Worked>;
}

const ID = /^[a-z0-9][a-z0-9-]{0,199}$/;
/** A git blob's id, or a hash as long: never text. */
const VERSION = /^(?:[0-9a-f]{40}|[0-9a-f]{64})?$/;
const MARK = /^[0-9a-f]{16}$/;
/** `fingerprint`'s form: a length and 53 bits, never text. */
const PRINT = /^\d{1,9}:[0-9a-f]{1,14}$/;
export const isId = (v: unknown): v is string => typeof v === "string" && ID.test(v);
const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);

/** What an entry holds. Whatever isn't ours, or isn't an id, reads as not there. */
export function parsePersonal(raw: string | null): Personal {
  let v: Partial<Record<"v" | "recent" | "starred" | "watched" | "seen" | "worked", unknown>> = {};
  try {
    v = (JSON.parse(raw ?? "null") as typeof v | null) ?? {};
  } catch {
    /* junk: nothing's kept */
  }
  if (v.v !== 1) v = {};
  const ids = (xs: unknown, max: number) => [...new Set(list(xs).filter(isId))].slice(0, max);
  const pairs = list(v.watched).filter((p): p is [string, string] => Array.isArray(p) && isId(p[0]) && typeof p[1] === "string" && VERSION.test(p[1]));
  const worked = list(v.worked).flatMap((w): [string, Worked][] => {
    const [id, mark, on, done] = list(w);
    const steps = [...new Set(list(done).filter((n): n is number => Number.isInteger(n) && (n as number) >= 0 && (n as number) < MAX_STEPS))].sort((a, b) => a - b);
    return isId(id) && typeof mark === "string" && PRINT.test(mark) && (on === 0 || on === 1) ? [[id, { mark, on: on === 1, done: steps }]] : [];
  });
  return { worked: new Map(worked.slice(0, MAX_WORKED)), recent: ids(v.recent, MAX_RECENT), starred: ids(v.starred, MAX_KEPT), watched: new Map(pairs.slice(0, MAX_KEPT)), seen: [...new Set(list(v.seen).filter((m): m is string => typeof m === "string" && MARK.test(m)))].slice(0, MAX_SEEN) };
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

/** Page `id`, whose text has the mark `mark`, as it's worked through now: from what's kept of that text, or of none. The last touched stay past the limit. */
const working = (id: string, mark: string, to: (was: Worked) => Partial<Worked>) => (p: Personal): Personal => {
  const kept = p.worked.get(id);
  const was = kept?.mark === mark ? kept : { mark, on: true, done: [] };
  const now = { ...was, ...to(was) };
  const rest = [...p.worked].filter(([k]) => k !== id);
  // Stopped with nothing ticked, there's nothing to keep.
  return { ...p, worked: new Map((now.on || now.done.length ? [[id, now] as const, ...rest] : rest).slice(0, MAX_WORKED)) };
};

/** Shows the boxes of `id`'s steps, or hides them and keeps their ticks. */
export const workThrough = (id: string, mark: string, on: boolean) => working(id, mark, () => ({ on }));
/** Ticks step `n`, or unticks it. */
export const tickStep = (id: string, mark: string, n: number, on: boolean) => working(id, mark, ({ done }) => ({ on: true, done: [...done.filter((x) => x !== n), ...(on ? [n] : [])].sort((a, b) => a - b) }));
/** Unticks every step. */
export const startAgain = (id: string, mark: string) => working(id, mark, () => ({ on: true, done: [] }));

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

/** `person`: on a team server, their GitHub account id or a guest's own; "" where the server answers one person. */
export const personalKey = (token: string, person: number | string) => `${PERSONAL_PREFIX}${appRepo() ?? `~${fingerprint(token)}`}:${person}`;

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
export function usePersonal(place: PersonalPlace | undefined, person: number | string | null): Mine | null {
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
      const text = JSON.stringify({ v: 1, ...next, watched: [...next.watched], worked: next.worked.size ? [...next.worked].map(([id, w]) => [id, w.mark, w.on ? 1 : 0, w.done]) : undefined });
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
