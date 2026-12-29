import { afterEach, describe, expect, it } from "vitest";
import { setAppBase } from "../src/base.js";
import { forgetPiles, keepPile, keptPile, leftIn, parsePile, passed, pileOf, placeIn } from "../src/pile.js";

// Going through a list of pages: the steps, and what the tab keeps of it, which is page ids alone.

afterEach(() => {
  setAppBase("");
  sessionStorage.clear();
});

describe("a pile", () => {
  it("is the list's pages in its order, each once", () => {
    const pile = pileOf(["b", "a", "b", "c"]);
    expect(pile.ids).toEqual(["b", "a", "c"]);
    expect([placeIn(pile, "b"), placeIn(pile, "a"), placeIn(pile, "c")]).toEqual([
      { n: 1, of: 3, next: "a" },
      { n: 2, of: 3, next: "c" },
      { n: 3, of: 3, next: null },
    ]);
    expect(placeIn(pile, "d")).toBeNull();
    expect(placeIn(null, "a")).toBeNull();
  });

  it("holds every page of a long list shown whole, and keeps them all over a reload", () => {
    const ids = Array.from({ length: 5000 }, (_, i) => `page-${i}`);
    const pile = passed(pileOf(ids), "page-0", true);
    expect([placeIn(pile, "page-4999"), leftIn(pile).length]).toEqual([{ n: 5000, of: 5000, next: null }, 4999]);
    keepPile(sessionStorage, pile);
    expect(keptPile(sessionStorage)).toEqual(pile);
  });

  it("knows what's left: skipped, or passed over by opening one further on", () => {
    let pile = pileOf(["a", "b", "c", "d"]);
    pile = passed(pile, "a", true);
    pile = passed(pile, "b", false);
    pile = passed(pile, "d", true); // opened from elsewhere: c never was
    expect(leftIn(pile)).toEqual(["b", "c"]);
    // Gone back to, one is done with, or left after all. Places never move.
    pile = passed(passed(pile, "b", true), "a", false);
    expect(leftIn(pile)).toEqual(["a", "c"]);
    expect(placeIn(pile, "b")).toEqual({ n: 2, of: 4, next: "c" });
    expect(passed(pile, "b", true).done).toEqual(pile.done);
  });
});

describe("what the tab keeps of it", () => {
  it("is ids and nothing else, per repository, until it's stopped", () => {
    const pile = passed(pileOf(["a", "b"]), "a", true);
    keepPile(sessionStorage, pile);
    expect(sessionStorage.length).toBe(1);
    expect(JSON.parse(sessionStorage.getItem(sessionStorage.key(0)!)!)).toEqual({ v: 1, ids: ["a", "b"], done: ["a"] });
    expect(keptPile(sessionStorage)).toEqual(pile);
    setAppBase("/r/other");
    expect(keptPile(sessionStorage)).toBeNull();
    keepPile(sessionStorage, pileOf(["c"]));
    setAppBase("");
    expect(keptPile(sessionStorage)).toEqual(pile);
    keepPile(sessionStorage, null);
    expect([keptPile(sessionStorage), sessionStorage.length]).toEqual([null, 1]);
  });

  it("goes with a Disconnect or a new token, every repository's, and nothing else does", () => {
    sessionStorage.setItem("another", "x");
    for (const base of ["", "/r/one", "/r/two"]) {
      setAppBase(base);
      keepPile(sessionStorage, pileOf(["a", "b"]));
    }
    forgetPiles(sessionStorage);
    expect([sessionStorage.length, sessionStorage.key(0)]).toEqual([1, "another"]);
  });

  const good = { v: 1, ids: ["a", "b"], done: ["a"] };
  it.each([
    ["nothing", null],
    ["junk", "{"],
    ["null", "null"],
    ["another version", JSON.stringify({ ...good, v: 2 })],
    ["no page", JSON.stringify({ ...good, ids: [], done: [] })],
    ["a title in place of an id", JSON.stringify({ ...good, ids: ["a", "Deploy to production"] })],
    ["a title among those done", JSON.stringify({ ...good, done: ["Deploy to production"] })],
    ["a page twice", JSON.stringify({ ...good, ids: ["a", "b", "a"] })],
    ["ids that aren't a list", JSON.stringify({ ...good, ids: "ab" })],
  ])("reads as none where it's %s", (_what, raw) => {
    expect(parsePile(JSON.stringify(good))).toEqual({ ids: ["a", "b"], done: ["a"] });
    expect(parsePile(raw)).toBeNull();
  });

  it("isn't kept where the browser blocks storage, and nothing breaks", () => {
    const blocked = { getItem: () => { throw new Error("blocked"); }, setItem: () => { throw new Error("blocked"); }, removeItem: () => { throw new Error("blocked"); } };
    keepPile(blocked, pileOf(["a"]));
    keepPile(blocked, null);
    expect([keptPile(blocked), keptPile(null)]).toEqual([null, null]);
    keepPile(null, pileOf(["a"]));
  });
});
