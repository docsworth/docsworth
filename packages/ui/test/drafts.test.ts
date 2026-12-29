import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { apart, together } from "../src/apart.js";
import { DRAFT_PREFIX, DraftKeeper, fingerprint, forgetDrafts, keepAlive, tabDrafts } from "../src/drafts.js";

// Drafts kept for this tab (src/drafts.ts): written after a pause, removed for good when the PR
// opens or the person cancels, and nothing written back by a keystroke or a flush after that.

function memory() {
  const m = new Map<string, string>();
  return {
    m,
    getItem: (k: string) => m.get(k) ?? null,
    setItem: (k: string, v: string) => void m.set(k, v),
    removeItem: (k: string) => void m.delete(k),
    key: (i: number) => [...m.keys()][i] ?? null,
    get length() {
      return m.size;
    },
  };
}

const KEY = `${DRAFT_PREFIX}edit:rb-x`;
const NOW = () => new Date("2026-12-10T10:42:00Z");

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe("DraftKeeper", () => {
  it("writes the latest value at most every 400 ms, and reads it back", () => {
    const store = memory();
    const keeper = new DraftKeeper<{ text: string }>(store, KEY, 400, NOW);
    keeper.save({ text: "a" });
    keeper.save({ text: "ab" });
    expect(store.m.has(KEY)).toBe(false);
    vi.advanceTimersByTime(400);
    expect(JSON.parse(store.m.get(KEY)!)).toEqual({ text: "ab", v: 1, saved: "2026-12-10T10:42:00.000Z" });
    expect(new DraftKeeper(store, KEY).read()).toEqual({ text: "ab", v: 1, saved: "2026-12-10T10:42:00.000Z" });
  });

  it("flushes at once on request (pagehide, unmount)", () => {
    const store = memory();
    const keeper = new DraftKeeper<{ text: string }>(store, KEY, 400, NOW);
    keeper.save({ text: "a" });
    keeper.flush();
    expect(store.m.has(KEY)).toBe(true);
  });

  it("once closed, removes the draft, and nothing written just before or after brings it back", () => {
    const store = memory();
    const keeper = new DraftKeeper<{ text: string }>(store, KEY, 400, NOW);
    keeper.save({ text: "a" });
    keeper.flush();
    keeper.save({ text: "typed just before submit" });
    keeper.close();
    expect(store.m.has(KEY)).toBe(false);
    vi.advanceTimersByTime(1000);
    keeper.save({ text: "typed after" });
    keeper.flush();
    vi.advanceTimersByTime(1000);
    expect(store.m.has(KEY)).toBe(false);
  });

  it("suspended while a PR is being opened: keeps what was written, writes nothing more, and resumes", () => {
    const store = memory();
    const keeper = new DraftKeeper<{ text: string }>(store, KEY, 400, NOW);
    keeper.save({ text: "sent" });
    keeper.flush();
    keeper.save({ text: "typed as it was sent" });
    keeper.suspend();
    keeper.flush();
    keeper.save({ text: "while sending" });
    keeper.flush();
    vi.advanceTimersByTime(1000);
    expect(JSON.parse(store.m.get(KEY)!).text).toBe("sent");
    keeper.resume();
    keeper.save({ text: "after a failed send" });
    vi.advanceTimersByTime(400);
    expect(JSON.parse(store.m.get(KEY)!).text).toBe("after a failed send");
  });

  it("retires with the screen: writes its latest, and nothing after", () => {
    const store = memory();
    const keeper = new DraftKeeper<{ text: string }>(store, KEY, 400, NOW);
    keeper.save({ text: "saved" });
    keeper.retire({ text: "latest, not yet saved" });
    expect(JSON.parse(store.m.get(KEY)!).text).toBe("latest, not yet saved");
    keeper.save({ text: "a late effect" });
    keeper.flush();
    vi.advanceTimersByTime(1000);
    expect(JSON.parse(store.m.get(KEY)!).text).toBe("latest, not yet saved");
    // A closed keeper stays closed: retiring after a PR opened writes nothing back.
    const closed = new DraftKeeper<{ text: string }>(store, `${KEY}2`, 400, NOW);
    closed.close();
    closed.retire({ text: "x" });
    expect(store.m.has(`${KEY}2`)).toBe(false);
  });

  it("clears (the screen is clean again) and goes on saving after", () => {
    const store = memory();
    const keeper = new DraftKeeper<{ text: string }>(store, KEY, 400, NOW);
    keeper.save({ text: "a" });
    keeper.flush();
    keeper.save({ text: "pending" });
    keeper.clear();
    vi.advanceTimersByTime(1000);
    expect(store.m.has(KEY)).toBe(false);
    keeper.save({ text: "again" });
    vi.advanceTimersByTime(400);
    expect(JSON.parse(store.m.get(KEY)!).text).toBe("again");
  });

  it("reads nothing it didn't write: no value, bad JSON, another version", () => {
    const store = memory();
    const keeper = new DraftKeeper(store, KEY);
    expect(keeper.read()).toBeNull();
    store.m.set(KEY, "{not json");
    expect(keeper.read()).toBeNull();
    store.m.set(KEY, JSON.stringify({ v: 2, saved: "x", text: "a" }));
    expect(keeper.read()).toBeNull();
  });

  it("keeps working, keeping nothing, where storage throws", () => {
    const throwing = {
      getItem: () => {
        throw new Error("blocked");
      },
      setItem: () => {
        throw new Error("blocked");
      },
      removeItem: () => {
        throw new Error("blocked");
      },
    };
    const keeper = new DraftKeeper<{ text: string }>(throwing, KEY);
    keeper.save({ text: "a" });
    expect(() => keeper.flush()).not.toThrow();
    expect(keeper.read()).toBeNull();
    expect(() => keeper.close()).not.toThrow();
  });
});

describe("the drafts' storage", () => {
  it("is session storage, never local storage", () => {
    expect(tabDrafts()).toBe(sessionStorage);
  });

  it("forgets every draft, and nothing else", () => {
    const store = memory();
    store.m.set(`${DRAFT_PREFIX}edit:a`, "1");
    store.m.set(`${DRAFT_PREFIX}capture`, "2");
    store.m.set("docsworth-token", "t");
    forgetDrafts(store);
    expect([...store.m.keys()]).toEqual(["docsworth-token"]);
  });
});

describe("keepAlive", () => {
  it("pings every ten minutes until stopped, and a failed ping stops nothing", async () => {
    const ping = vi.fn(async () => {
      throw new Error("offline");
    });
    const stop = keepAlive(ping);
    vi.advanceTimersByTime(10 * 60_000 - 1);
    expect(ping).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    vi.advanceTimersByTime(10 * 60_000);
    expect(ping).toHaveBeenCalledTimes(2);
    stop();
    vi.advanceTimersByTime(60 * 60_000);
    expect(ping).toHaveBeenCalledTimes(2);
  });
});

describe("fingerprint", () => {
  it("tells texts apart without keeping them", () => {
    expect(fingerprint("a page")).toBe(fingerprint("a page"));
    expect(fingerprint("a page")).not.toBe(fingerprint("a page."));
    expect(fingerprint("ab")).not.toBe(fingerprint("ba"));
    // Short whatever the text: a length and 53 bits, never the text.
    expect(fingerprint("secret ".repeat(100_000))).toMatch(/^700000:[0-9a-f]{1,14}$/);
  });
});

describe("one text kept as its difference from another", () => {
  it("comes back whole, whatever changed and where", () => {
    for (const [text, from] of [["abc", "abc"], ["", "abc"], ["abc", ""], ["aaa", "aa"], ["aXc", "abc"], ["one\ntwo\n", "one\n2\nthree\n"], ["abab", "ab"]] as const) {
      const kept = apart(text, from);
      expect(together(kept, from), `${text} from ${from}`).toBe(text);
      expect(kept.head + kept.tail).toBeLessThanOrEqual(Math.min(text.length, from.length));
    }
    expect(apart(`${"x".repeat(1000)}1${"y".repeat(1000)}`, `${"x".repeat(1000)}22${"y".repeat(1000)}`).text).toBe("1");
  });

  it("goes first where the storage has no room, so what was typed is kept", () => {
    const kept = new Map<string, string>();
    const small = { getItem: (k: string) => kept.get(k) ?? null, removeItem: (k: string) => void kept.delete(k), setItem: (k: string, v: string) => { if (v.length > 200) throw new Error("full"); kept.set(k, v); } };
    const keeper = new DraftKeeper<{ text: string; was?: string }>(small, "k", 0, undefined, ({ was: _, ...less }) => less);
    keeper.save({ text: "typed", was: "short" });
    keeper.flush();
    expect(keeper.read()).toMatchObject({ text: "typed", was: "short" });
    keeper.save({ text: "typed more", was: "x".repeat(300) });
    keeper.flush();
    expect([keeper.read()?.text, "was" in keeper.read()!]).toEqual(["typed more", false]);
    keeper.save({ text: "y".repeat(300) });
    keeper.flush(); // no room even so: the last one stays
    expect(keeper.read()?.text).toBe("typed more");
  });
});
