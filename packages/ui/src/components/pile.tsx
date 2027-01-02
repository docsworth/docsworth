import { useEffect, useRef, useState } from "preact/hooks";
import { tabDrafts } from "../drafts.js";
import { useGuest } from "../guest.js";
import { pageRoute } from "../markdown.js";
import { keepPile, keptPile, leftIn, passed, type Pile, pileOf, placeIn } from "../pile.js";
import type { VerifyResult } from "../types.js";
import { Link, type Navigate } from "./basics.js";
import { VerifyDone } from "./forms.js";

// Going through a list of pages one at a time (../pile.ts keeps which): the button by a list, the bar at
// the foot of each of its pages, and what's said on moving on. The bar has ids alone, so it asks the
// server for nothing and names no page.

/** What a Verify said, shown on the page it moved on to: nothing else says it again. In memory alone. */
interface Said {
  id: string;
  title: string;
  result: VerifyResult;
}

/** What's said at `at`, where moving on led: of the page verified before it, and, after the last page, of the whole. */
interface PileNote {
  at: string;
  said?: Said;
  end?: { of: number; left: string[] };
}

export interface PileNow {
  /** Where a page is in the pile being gone through; null where there's none, or it isn't in it. */
  place: (id: string) => { n: number; of: number; next: string | null } | null;
  /** Starts going through `ids`, from the list on screen. */
  start: (ids: readonly string[]) => void;
  /** On from page `id`, done with it or leaving it for later: to the next page, or after the last to the list it started from. */
  on: (id: string, done: boolean) => void;
  /** After a Verify on page `said.id`: on to the next with what it said, true; false where the pile was stopped meanwhile. */
  verified: (said: Said) => boolean;
  stop: () => void;
  /** Whether a verify of page `id` is being written: its bar waits for it. */
  busy: (id: string) => boolean;
  /** Says one is, until what it gives is called: each verify ends its own wait and no other's. */
  hold: (id: string) => () => void;
  /** The page on screen's way to its Verify, for someone who can: the bar has it too, for a reader at the page's end. */
  verify: (() => void) | null;
  offer: (verify: (() => void) | null) => void;
  note: PileNote | null;
}

/** `here`: the screen's address, as `navigate` takes it. */
export function usePile(here: string, navigate: Navigate): PileNow {
  const [store] = useState(tabDrafts);
  const [pile, setPile] = useState<Pile | null>(() => keptPile(store));
  const [writing, setWriting] = useState<readonly { id: string }[]>([]);
  const [note, setNote] = useState<PileNote | null>(null);
  const [verify, setVerify] = useState<{ go: () => void } | null>(null);
  // As it is now, for a verify's answer that comes after the pile changed.
  const now = useRef(pile);
  // The list it started from: not kept, as its address can hold a label or a folder. After a reload, the overview.
  const from = useRef("/");
  const put = (next: Pile | null) => {
    now.current = next;
    setPile(next);
    keepPile(store, next);
  };
  // Said once: gone when the person leaves the screen it was said on.
  useEffect(() => setNote((n) => (n && n.at !== here ? null : n)), [here]);
  const go = (at: string, more: Omit<PileNote, "at">) => {
    setNote(more.said || more.end ? { at, ...more } : null);
    navigate(at);
  };
  const on = (id: string, done: boolean, said?: Said) => {
    const place = placeIn(now.current, id);
    if (!place) return false;
    const next = passed(now.current!, id, done);
    put(place.next === null ? null : next);
    if (place.next === null) go(from.current, { said, end: { of: place.of, left: leftIn(next) } });
    else go(pageRoute(place.next), { said });
    return true;
  };
  return {
    place: (id) => placeIn(pile, id),
    start: (ids) => {
      const next = pileOf(ids);
      if (!next.ids.length) return;
      from.current = here;
      put(next);
      go(pageRoute(next.ids[0]!), {});
    },
    on,
    verified: (said) => on(said.id, true, said),
    stop: () => put(null),
    busy: (id) => writing.some((w) => w.id === id),
    hold: (id) => {
      const mine = { id };
      setWriting((all) => [...all, mine]);
      return () => setWriting((all) => all.filter((w) => w !== mine));
    },
    verify: verify && verify.go,
    offer: (go) => setVerify(go && { go }),
    note: note && note.at === here ? note : null,
  };
}

/** By a list on screen: goes through its pages, in its order. Nothing for a list of one, which a click opens. */
export function GoThrough({ ids, start }: { ids: readonly string[]; start: PileNow["start"] }) {
  const n = new Set(ids).size;
  // It's for putting pages right, one after another, which isn't a guest's to do.
  const guest = useGuest();
  if (n < 2 || guest !== false) return null;
  return (
    <p class="dw-go-through">
      <button type="button" class="secondary" onClick={() => start(ids)}>
        Go through these {n}, one at a time
      </button>
    </p>
  );
}

/** At the foot of a page in the pile, over it as it scrolls. */
export function PileBar({ pile, id }: { pile: PileNow; id: string }) {
  const place = pile.place(id);
  if (!place) return null;
  const busy = pile.busy(id);
  return (
    <div class="dw-pile" role="group" aria-label="Going through a list of pages">
      <span class="dw-pile-at dw-num" role="status">
        <span class="dw-pile-word">Page </span>
        {place.n} of {place.of}
      </span>
      {pile.verify && (
        <button type="button" class="secondary" disabled={busy} title="To this page's Verify" onClick={pile.verify}>
          Verify…
        </button>
      )}
      <button type="button" class="secondary" disabled={busy} title="Leave this one for later" onClick={() => pile.on(id, false)}>
        Skip
      </button>
      <button type="button" disabled={busy} title={place.next === null ? "Done with the last one: back to the list" : "Done with this one: on to the next"} onClick={() => pile.on(id, true)}>
        {place.next === null ? "Finish" : "Next"}
      </button>
      <button type="button" class="secondary dw-pile-stop" aria-label="Stop going through the list" title="Stop going through the list" onClick={pile.stop} />
    </div>
  );
}

/** Above the screen moving on led to: what the Verify before it said, and after the last page, how it went. */
export function PileSaid({ pile, navigate }: { pile: PileNow; navigate: Navigate }) {
  if (!pile.note) return null;
  const { said, end } = pile.note;
  return (
    <section class="dw-pile-said" aria-label="Going through a list of pages">
      {said && (
        <>
          <p class="dw-muted">
            {end ? "The last page" : "The page before this"},{" "}
            <Link href={pageRoute(said.id)} navigate={navigate}>
              {said.title}
            </Link>
            :
          </p>
          <VerifyDone title={said.title} result={said.result} shown />
        </>
      )}
      {end && (
        <div class="dw-note" role="status">
          {end.left.length === 0 ? (
            end.of === 1 ? "You've been through it." : `You've been through all ${end.of} pages.`
          ) : (
            <>
              That's the end of the list. {end.left.length} of its {end.of} pages {end.left.length === 1 ? "is" : "are"} left: skipped, or not opened.{" "}
              <button type="button" class="secondary" onClick={() => pile.start(end.left)}>
                {end.left.length === 1 ? "Go to it" : `Go through those ${end.left.length}`}
              </button>
            </>
          )}
        </div>
      )}
    </section>
  );
}
