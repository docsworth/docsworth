import { afterEach, describe, expect, it } from "vitest";
import { setAppBase } from "../src/base.js";
import { foldersOf, newPageHref, newPagePlace, startPageHref } from "../src/folders.js";
import { matchTitles } from "../src/fuzzy.js";
import { forgetPersonal, opened, parsePersonal, type Personal, personalKey, shown, star, watch } from "../src/personal.js";

// What the browser keeps of someone's pages (personal.ts): ids and versions only, bounded, and
// whatever else is found there reads as nothing. And the pure parts of the wiki's getting around.

const V1 = "a".repeat(40);
const V2 = "b".repeat(64);
const NONE = parsePersonal(null);
const plain = (p: Personal) => ({ recent: p.recent, starred: p.starred, watched: [...p.watched] });
const text = (p: Record<string, unknown>) => JSON.stringify({ v: 1, ...p });

describe("what's kept", () => {
  it("reads junk, and another format's entry, as nothing kept", () => {
    const empty = { recent: [], starred: [], watched: [] };
    for (const raw of [null, "", "{", "null", "1", '"x"', "[]", "[1]", "{}", '{"v":2,"starred":["rb-a"]}', text({ recent: "rb-a", starred: { 0: "rb-a" }, watched: { "rb-a": V1 } })]) {
      expect(plain(parsePersonal(raw)), String(raw)).toEqual(empty);
    }
  });

  it("drops what isn't an id or a version, so no text is ever read back or kept on", () => {
    const p = parsePersonal(
      text({
        recent: ["rb-a", "Deploy to production", "knowledge/runbooks/a.md", "", 7, null, ["rb-b"], "RB-A", "-a", "a".repeat(201), "rb-a", "rb-c"],
        starred: ["rb-a", "__proto__"],
        watched: [["rb-a", V1], ["rb-b", V2], ["rb-c", ""], ["rb-d", "the page's text"], ["rb-e", 3], ["Not an id", V1], "rb-f", ["rb-g"]],
      }),
    );
    expect(plain(p)).toEqual({ recent: ["rb-a", "rb-c"], starred: ["rb-a"], watched: [["rb-a", V1], ["rb-b", V2], ["rb-c", ""]] });
  });

  it("holds 20 recent, 100 starred and 100 watched at most, the oldest going first, read or added", () => {
    const ids = Array.from({ length: 150 }, (_, i) => `p-${i}`);
    const read = parsePersonal(text({ recent: ids, starred: ids, watched: ids.map((id) => [id, V1]) }));
    expect([read.recent.length, read.starred.length, read.watched.size]).toEqual([20, 100, 100]);
    let p = NONE;
    for (const id of ids) p = watch(id, true, V1)(star(id, true)(opened(id, V1)(p)));
    expect([p.recent.length, p.starred.length, p.watched.size]).toEqual([20, 100, 100]);
    expect([p.recent[0], p.starred[0], [...p.watched.keys()][0]]).toEqual(["p-149", "p-149", "p-149"]);
    expect([p.recent.at(-1), p.starred.at(-1), [...p.watched.keys()].at(-1)]).toEqual(["p-130", "p-50", "p-50"]);
  });

  it("puts an opened page first, once, and marks a watched one seen at the version opened, in its place", () => {
    let p = watch("rb-b", true, V1)(watch("rb-a", true, V1)(NONE));
    p = opened("rb-a", V2)(opened("rb-b", V1)(opened("rb-a", V1)(p)));
    expect(plain(p)).toEqual({ recent: ["rb-a", "rb-b"], starred: [], watched: [["rb-b", V1], ["rb-a", V2]] });
    expect(plain(opened("rb-c", V1)(p)).watched).toEqual(plain(p).watched); // opening doesn't watch
  });

  it("keeps the marks of comments shown, 2,000 at most, ones shown again among the newest; anything else there isn't read", () => {
    const mark = (n: number) => n.toString(16).padStart(16, "0");
    const many = Array.from({ length: 2100 }, (_, i) => mark(i));
    expect(parsePersonal(text({ seen: [mark(1), "a comment's text", 7, null, mark(1), mark(2).toUpperCase().replace("2", "A"), `${mark(3)}0`, mark(2)] })).seen).toEqual([mark(1), mark(2)]);
    for (const junk of [undefined, mark(1), { 0: mark(1) }]) expect(parsePersonal(text({ starred: ["rb-a"], seen: junk }))).toMatchObject({ starred: ["rb-a"], seen: [] });
    expect(parsePersonal(text({ seen: many })).seen).toHaveLength(2000);
    let p = NONE;
    for (const m of many) p = shown([m])(p);
    expect([p.seen.length, p.seen[0], p.seen.at(-1)]).toEqual([2000, mark(2099), mark(100)]);
    expect(shown([mark(2098), mark(1500)])(p)).toBe(p); // in the newer half: nothing's written
    p = shown([mark(100), mark(2099)])(p); // about to go
    expect([p.seen.length, p.seen.slice(0, 3), p.seen.at(-1)]).toEqual([2000, [mark(100), mark(2099), mark(2098)], mark(101)]);
  });

  it("stars and watches, and stops", () => {
    const p = watch("rb-a", true, V1)(star("rb-a", true)(NONE));
    expect(plain(star("rb-a", false)(p))).toEqual({ recent: [], starred: [], watched: [["rb-a", V1]] });
    expect(plain(watch("rb-a", false)(p))).toEqual({ recent: [], starred: ["rb-a"], watched: [] });
  });
});

describe("whose lists they are", () => {
  afterEach(() => setAppBase(""));

  it("keeps one entry per repository, and per person, by account id", () => {
    setAppBase("/r/one");
    expect(personalKey("t1", "")).toBe("docsworth.personal:one:");
    expect(personalKey("t2", "")).toBe("docsworth.personal:one:"); // the repo names it, not the token
    expect(personalKey("t1", 101)).toBe("docsworth.personal:one:101");
    setAppBase("");
    // `serve <dir>` has no name: its token, each folder's own, stands for it, and isn't in the key.
    const [a, b] = [personalKey("k".repeat(43), ""), personalKey("m".repeat(43), "")];
    expect(a).not.toBe(b);
    expect(a).toMatch(/^docsworth\.personal:~43:[0-9a-f]+:$/);
    expect(a).not.toContain("kkkk");
  });

  it("forgets every repository's and person's, and nothing else", () => {
    const m = new Map([["docsworth.personal:one:", "1"], ["docsworth-token", "t"], ["docsworth.personal:two:101", "2"], ["docsworth-theme", "dark"], ["docsworth.personal:~x:", "3"]]);
    const storage = { get length() { return m.size; }, key: (i: number) => [...m.keys()][i] ?? null, removeItem: (k: string) => void m.delete(k) };
    forgetPersonal(storage);
    expect([...m.keys()]).toEqual(["docsworth-token", "docsworth-theme"]);
    const blocked = { get length(): number { throw new Error("blocked"); }, key: () => null, removeItem: () => {} };
    expect(() => forgetPersonal(blocked)).not.toThrow();
  });
});

describe("New page here", () => {
  it("takes the folder and the type its pages have; none at the root or among the ADRs", () => {
    expect(newPageHref("runbooks")).toBe("/capture?dir=runbooks&type=runbook");
    expect(newPageHref("runbooks/db")).toBe("/capture?dir=runbooks%2Fdb&type=runbook");
    expect(newPageHref("services/payments")).toBe("/capture?dir=services%2Fpayments&type=service");
    expect(newPageHref("services")).toBe("/capture?type=service"); // a new service gets its own folder there
    expect(newPageHref("onboarding")).toBe("/capture?dir=onboarding&type=guide");
    expect(newPageHref("policies")).toBe("/capture?dir=policies&type=policy");
    expect(newPageHref("security")).toBe("/capture?dir=security");
    expect(newPageHref("constructor")).toBe("/capture?dir=constructor");
    expect([newPageHref("."), newPageHref("decisions"), newPageHref("decisions/2026")]).toEqual([null, null, null]);
  });

  it("reads back what it wrote, and drops a place no folder could be", () => {
    expect(newPagePlace("?dir=runbooks%2Fdb&type=runbook")).toEqual({ dir: "runbooks/db", type: "runbook" });
    expect(newPagePlace("")).toEqual({ dir: "", type: "" });
    // What a search found none of, as its title, on one line and cut.
    expect(newPagePlace(`?${new URLSearchParams({ title: ` the "old"\n\tguide ${"x".repeat(300)}` })}`).title).toBe(`the old guide ${"x".repeat(186)}`);
    expect(startPageHref("x", { folder: "decisions", type: "adr" })).toBe("/capture?title=x");
    expect(startPageHref("x", { folder: "services", type: "" })).toBe("/capture?type=service&title=x");
    expect(startPageHref(' "" ', { folder: "", type: "" })).toBeNull();
    for (const dir of ["..", "../x", "a/../b", "./a", "/etc", "a//b", "a/", "a\\b", "x".repeat(201)]) expect(newPagePlace(`?${new URLSearchParams({ dir })}`).dir, dir).toBe("");
    for (const type of ["adr", "Runbook", "constructor", "<b>"]) expect(newPagePlace(`?${new URLSearchParams({ type })}`).type, type).toBe("");
  });
});

describe("the filter's matches", () => {
  const pages = ["Roll back a deploy", "Deploy to production", "Payments API", "Deprecated ploys"].map((title) => ({ title }));
  const titles = (q: string) => matchTitles(q, pages).map((m) => m.page.title);

  it("keeps the titles that hold what's typed; its letters in order only when none does", () => {
    expect(titles("deploy")).toEqual(["Deploy to production", "Roll back a deploy"]);
    expect(titles("dtpr")).toEqual(["Deploy to production"]);
    expect(titles("zzz")).toEqual([]);
    expect(matchTitles("API", pages)[0]!.marks).toEqual([[9, 12]]);
    // Letters that only happen to sit together aren't what was typed: they hide no other match.
    const spaced = ["foobar", "foo / bar"].map((title) => ({ title }));
    expect(matchTitles("foo bar", spaced).map((m) => m.page.title).sort()).toEqual(["foo / bar", "foobar"]);
    expect(matchTitles(" FOO B", [...spaced, { title: "The foo bar" }]).map((m) => m.page.title)).toEqual(["The foo bar"]);
  });
});

it("names a page's folders from the root down, by the knowledge root", () => {
  expect(foldersOf("knowledge/services/pay/index.md", "knowledge/")).toEqual([".", "services", "services/pay"]);
  expect(foldersOf("elsewhere/a.md", "knowledge")).toEqual(["."]);
});
