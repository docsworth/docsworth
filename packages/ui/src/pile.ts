// Going through a list of pages one at a time: which pages they are, and which the person is done with.
// It's this tab's alone, in its session storage, so a reload keeps the place: page ids and nothing else,
// never a title. The list it started from chose the ids, so going through it asks for no page a click on
// the list wouldn't. Disconnect and a new token forget it (forgetPiles).

import { appRepo } from "./base.js";
import type { DraftStore } from "./drafts.js";
import { isId } from "./personal.js";

const PREFIX = "docsworth-pile:";

export interface Pile {
  /** In the list's order, each once. */
  ids: readonly string[];
  /** Those verified, or left with Next. The rest are still to go through: skipped, or not reached. */
  done: readonly string[];
}

const once = (ids: readonly string[]) => [...new Set(ids)];

/** Every page given, however many: a list shown whole can hold thousands, and its button says how many. */
export const pileOf = (ids: readonly string[]): Pile => ({ ids: once(ids), done: [] });

/** Where page `id` is in it, from 1, and the page after it; null where it isn't one of them. */
export function placeIn(pile: Pile | null, id: string): { n: number; of: number; next: string | null } | null {
  const at = pile ? pile.ids.indexOf(id) : -1;
  return at < 0 ? null : { n: at + 1, of: pile!.ids.length, next: pile!.ids[at + 1] ?? null };
}

/** On from page `id`: `done` with it, or leaving it for later. */
export const passed = (pile: Pile, id: string, done: boolean): Pile => ({ ...pile, done: done ? once([...pile.done, id]) : pile.done.filter((x) => x !== id) });

/** The pages still to go through, in order. */
export function leftIn(pile: Pile): string[] {
  const done = new Set(pile.done);
  return pile.ids.filter((id) => !done.has(id));
}

/** A stored pile. Whatever isn't ours, or isn't an id, reads as none. */
export function parsePile(raw: string | null): Pile | null {
  let v: Partial<Record<"v" | "ids" | "done", unknown>> = {};
  try {
    v = (JSON.parse(raw ?? "null") as typeof v | null) ?? {};
  } catch {
    /* junk: none */
  }
  const ids = (xs: unknown): xs is string[] => Array.isArray(xs) && xs.every(isId) && once(xs).length === xs.length;
  const { ids: all, done } = v;
  if (v.v !== 1 || !ids(all) || !ids(done) || !all.length) return null;
  const its = new Set(all);
  return { ids: all, done: done.filter((id) => its.has(id)) };
}

/** Kept per repository: one tab may move between two on the login service. */
const pileKey = () => `${PREFIX}${appRepo() ?? ""}`;

export function keptPile(store: DraftStore | null): Pile | null {
  try {
    return parsePile(store?.getItem(pileKey()) ?? null);
  } catch {
    return null;
  }
}

export function keepPile(store: DraftStore | null, pile: Pile | null): void {
  try {
    if (pile) store?.setItem(pileKey(), JSON.stringify({ v: 1, ids: pile.ids, done: pile.done }));
    else store?.removeItem(pileKey());
  } catch {
    /* storage blocked or full: a reload loses the place */
  }
}

/** Forgets every repository's: a Disconnect, or a new token. */
export function forgetPiles(storage: Pick<Storage, "length" | "key" | "removeItem">): void {
  try {
    const keys = Array.from({ length: storage.length }, (_, i) => storage.key(i)).filter((k) => k?.startsWith(PREFIX));
    for (const k of keys) storage.removeItem(k!);
  } catch {
    /* storage blocked: nothing was kept */
  }
}
