import { describe, expect, it } from "vitest";
import { diffBody, lineDiff } from "../src/core/line-diff.js";

// A history entry's change, line by line: unchanged runs folded, and a change too large to
// compare line by line shown whole, so the browser's thread is never held by the diff.

const lines = (prefix: string, n: number) => Array.from({ length: n }, (_, i) => `${prefix} ${i}`).join("\n");

describe("diffBody", () => {
  it("marks added and removed lines, and folds unchanged runs to three lines either side", () => {
    const before = `${lines("same", 20)}\nold line\n${lines("tail", 20)}`;
    const after = `${lines("same", 20)}\nnew line\n${lines("tail", 20)}`;
    const out = diffBody(before, after);
    expect(out.filter((l) => l.kind === "del").map((l) => l.text)).toEqual(["old line"]);
    expect(out.filter((l) => l.kind === "add").map((l) => l.text)).toEqual(["new line"]);
    expect(out.filter((l) => l.kind === "fold").map((l) => l.text)).toEqual(["17 unchanged lines", "17 unchanged lines"]);
    expect(out.filter((l) => l.kind === "same")).toHaveLength(6);
  });

  it("shows a change too large to compare line by line as the old text removed and the new added", () => {
    // 3,000 lines changed around one shared line: a line-by-line diff would keep it unchanged;
    // past the budget, it's removed with the old text and added with the new.
    const before = `${lines("old", 1500)}\nshared`;
    const after = `${lines("new", 1500)}\nshared`;
    const out = diffBody(before, after);
    expect(out.filter((l) => l.kind === "same" || l.kind === "fold")).toEqual([]);
    expect(out.filter((l) => l.text === "shared").map((l) => l.kind)).toEqual(["del", "add"]);
    expect(out).toHaveLength(3002);
  });

  it("lineDiff says so instead, for who would rather not show two whole texts", () => {
    expect(lineDiff(lines("old", 1500), lines("new", 1500))).toBeNull();
    expect(lineDiff("one\ntwo", "one\n2")).toEqual(diffBody("one\ntwo", "one\n2"));
  });

  it("stays quick on two different versions of a large page", () => {
    const out = diffBody(lines("old", 8000), lines("new", 8000));
    expect(out.slice(0, 8000).every((l) => l.kind === "del")).toBe(true);
    expect(out.slice(8000).every((l) => l.kind === "add")).toBe(true);
  });
});
