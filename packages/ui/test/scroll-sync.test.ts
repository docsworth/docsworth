import { describe, expect, it } from "vitest";
import { anchorsFor, mapScroll } from "../src/scroll-sync.js";

// Scroll sync's mapping (src/scroll-sync.ts): linear between headings, tops and ends paired.
// The DOM wiring needs layout, which happy-dom doesn't have: it's checked in the browser.

describe("scroll sync's mapping", () => {
  const anchors = anchorsFor(
    [
      { source: 100, preview: 300 },
      { source: 500, preview: 700 },
    ],
    1000,
    2000,
  );

  it("pairs the tops, each heading, and the ends", () => {
    expect(anchors).toEqual([
      { source: 0, preview: 0 },
      { source: 100, preview: 300 },
      { source: 500, preview: 700 },
      { source: 1000, preview: 2000 },
    ]);
  });

  it("maps linearly between them, both ways", () => {
    expect(mapScroll(anchors, 0, "source")).toBe(0);
    expect(mapScroll(anchors, 50, "source")).toBe(150);
    expect(mapScroll(anchors, 100, "source")).toBe(300);
    expect(mapScroll(anchors, 300, "source")).toBe(500);
    expect(mapScroll(anchors, 750, "source")).toBe(1350);
    expect(mapScroll(anchors, 5000, "source")).toBe(2000);
    expect(mapScroll(anchors, 500, "preview")).toBe(300);
    expect(mapScroll(anchors, 150, "preview")).toBe(50);
    for (const x of [0, 37, 100, 260, 999]) expect(mapScroll(anchors, mapScroll(anchors, x, "source"), "preview")).toBeCloseTo(x);
  });

  it("drops a pair out of order on either side, or past either side's end", () => {
    expect(
      anchorsFor(
        [
          { source: 200, preview: 100 },
          { source: 150, preview: 400 },
          { source: 300, preview: 50 },
          { source: 900, preview: 5000 },
        ],
        800,
        600,
      ),
    ).toEqual([
      { source: 0, preview: 0 },
      { source: 200, preview: 100 },
      { source: 800, preview: 600 },
    ]);
  });

  it("maps one side's end to the other's when headings lie past where one side can scroll", () => {
    // A short editor scrolls 200 px; its later headings are past that. Its end is the preview's end.
    const a = anchorsFor(
      [
        { source: 100, preview: 50 },
        { source: 300, preview: 400 },
        { source: 500, preview: 700 },
      ],
      200,
      1000,
    );
    expect(a).toEqual([
      { source: 0, preview: 0 },
      { source: 100, preview: 50 },
      { source: 200, preview: 1000 },
    ]);
    expect(mapScroll(a, 200, "source")).toBe(1000);
  });

  it("with no headings, or nothing to scroll, maps by proportion or not at all", () => {
    const plain = anchorsFor([], 400, 800);
    expect(mapScroll(plain, 100, "source")).toBe(200);
    expect(mapScroll(anchorsFor([], 0, 0), 100, "source")).toBe(0);
  });
});
