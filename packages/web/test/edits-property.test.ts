import { editsFor, RESTRICTED_PLACEHOLDER, TOO_SHORT } from "@docsworth/ui/edit";
import { describe, expect, it } from "vitest";
import { RESTRICTED } from "../../../src/core/acl.js";
import { applyEdits } from "../../../src/core/writes.js";

// The web editor's edits (packages/ui/src/edits.ts), applied by the server's own applyEdits to
// a whole file, frontmatter included, over random pages and random changes. The expected file
// comes from the generator's own edit script, not from editsFor's rules.

/** A small seeded generator (mulberry32), so a failure prints a case that can be replayed. */
function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

type Eol = "\n" | "\r\n" | "\r";
// Lines from a small pool, so repeats are common, with a fence line and lines that equal a
// frontmatter line among them.
// `x` is the start of the frontmatter's `x: 1`: as a last line with no line break, an old ending
// in it would match there too.
const POOL = ["a", "b", "c", "step", "run", "", "---", "- item", "# Heading", "title: T", "x: 1", "x", "  indented", "```", "end"];
const FRONTMATTER: Record<"lf" | "crlf", string> = { lf: "---\nid: p\ntitle: T\nx: 1\n---\n", crlf: "---\r\nid: p\r\ntitle: T\r\nx: 1\r\n---\r\n" };

interface Case {
  frontmatter: string;
  loaded: string;
  /** What the editor gives: LF only. */
  edited: string;
  /** The file the edits must produce, when the page's endings are uniform; else null. */
  expected: string | null;
  /** Some body line equals a frontmatter line, so the server may answer "more than once". */
  mayCollide: boolean;
}

function generate(next: () => number, distinct: boolean): Case {
  const pick = <T,>(xs: readonly T[]) => xs[Math.floor(next() * xs.length)]!;
  let fresh = 0;
  const line = () => (distinct ? `line ${fresh++}` : pick(POOL));
  const style = pick(["lf", "crlf", "cr", "mixed"] as const);
  const eolOf = (): Eol => (style === "lf" ? "\n" : style === "crlf" ? "\r\n" : style === "cr" ? "\r" : pick(["\n", "\r\n", "\r"] as const));
  const n = Math.floor(next() * 9);
  const a = Array.from({ length: n }, () => ({ text: line(), eol: eolOf() }));
  const aFinal = next() < 0.8;

  // The edit script: keep, delete or replace each line, with inserts in between. With
  // `distinct`, one contiguous region changes.
  const b: { text: string; kept?: Eol }[] = [];
  const regionStart = Math.floor(next() * (n + 1));
  const regionEnd = regionStart + Math.floor(next() * (n - regionStart + 1));
  for (let i = 0; i <= n; i++) {
    const inRegion = !distinct || (i >= regionStart && i <= regionEnd);
    if (inRegion && next() < 0.25) for (let k = Math.floor(next() * 3); k >= 0; k--) b.push({ text: line() });
    if (i === n) break;
    const r = next();
    const changeHere = distinct ? i >= regionStart && i < regionEnd : r < 0.3;
    if (!changeHere) b.push({ text: a[i]!.text, kept: a[i]!.eol });
    else if (!distinct && r < 0.15) continue; // deleted
    else b.push({ text: `${a[i]!.text}${distinct ? " changed" : "!"}` });
  }
  const bFinal = distinct ? aFinal : next() < 0.8;

  const join = (lines: { text: string; eol: string }[], final: boolean) => lines.map((l, i) => l.text + (i < lines.length - 1 || final ? l.eol : "")).join("");
  const loaded = join(a, aFinal);
  const edited = join(b.map((l) => ({ text: l.text, eol: "\n" })), bFinal);
  // A page with no line break has no ending of its own: new lines take "\n".
  const uniform: Eol | null = !/[\r\n]/.test(loaded) ? "\n" : style === "mixed" ? null : eolOf();
  const fence = style === "crlf" ? "crlf" : "lf";
  return {
    frontmatter: FRONTMATTER[fence],
    loaded,
    edited,
    expected: uniform ? FRONTMATTER[fence] + join(b.map((l) => ({ text: l.text, eol: uniform })), bFinal) : null,
    // A body line equal to a frontmatter line, or the start of one (as a last line with no line break).
    mayCollide: [...a, ...b].some((l) => l.text !== "" && ["id: p", "title: T", "x: 1"].some((f) => f.startsWith(l.text))),
  };
}

const lines = (s: string) => s.split(/\r\n|\r|\n/);
/** A line that could also be a whole line of YAML frontmatter: blank, indented, `-`, `#`, a quote, `...`, or `key:`. */
const frontmatterLike = (l: string) => l.trim() === "" || /^[\s\-#?'"]/.test(l) || l.startsWith("...") || /:(\s|$)/.test(l);
/**
 * Whether some line the frontmatter can't have comes before any `---` line: what every old needs.
 * The last of `ls` is "" or a line with no line break, which matches the start of a longer line:
 * it never anchors.
 */
const anchorable = (ls: string[]) => {
  for (const l of ls.slice(0, -1)) {
    if (/^---[ \t]*$/.test(l)) return false;
    if (!frontmatterLike(l)) return true;
  }
  return false;
};
const blank = (s: string) => s.trim() === "";

describe("editsFor through core's applyEdits", () => {
  it("is the placeholder that read shows for a hidden link", () => {
    expect(RESTRICTED_PLACEHOLDER).toBe(RESTRICTED);
  });

  it("turns any page into its edited version, keeping each line's ending, or is refused as ambiguous (20,000 cases)", { timeout: 60_000 }, () => {
    // EDITS_SEED replays another run (any failure prints its case number and the case).
    const next = rng(Number(process.env.EDITS_SEED ?? 1));
    const tally = { edits: 0, unchanged: 0, append: 0, collided: 0, refused: 0 };
    for (let i = 0; i < 20_000; i++) {
      const c = generate(next, false);
      // As a retry sends it, sometimes: with more context.
      const extraContext = [0, 0, 0, 1, 2, 4][Math.floor(next() * 6)]!;
      const r = editsFor(c.loaded, c.edited, { extraContext });
      const label = JSON.stringify({ case: i, extraContext, ...c, result: r });
      const same = lines(c.loaded).join("\n") === lines(c.edited).join("\n");
      // The kind follows from the case alone. A body of nothing but `---` lines can't be told
      // from the frontmatter's closing fence, whatever context it takes: refused.
      const onlyFences = lines(c.loaded).every((l) => l === "---" || l === "");
      if (blank(c.loaded)) expect(r.kind, label).toBe(blank(c.edited) ? "unchanged" : "append");
      else if (same) expect(r.kind, label).toBe("unchanged");
      else if (onlyFences && r.kind === "refused") {
        expect(r.reason, label).toBe(TOO_SHORT);
        tally.refused++;
        continue;
      } else expect(r.kind, label).toBe("edits");
      tally[r.kind as keyof typeof tally]++;
      if (r.kind !== "edits") continue;
      for (const e of r.edits) {
        expect(e.old.length, label).toBeGreaterThan(1); // more than its line-break anchor
        // Each old holds a line the frontmatter can't have, before any `---`; only the whole
        // body, sent as a last resort, may not.
        if (e.old !== `\n${c.loaded}`) expect(anchorable(lines(e.old.slice(1))), label).toBe(true);
      }
      let file: string;
      try {
        file = applyEdits(c.frontmatter + c.loaded, r.edits);
      } catch (err) {
        // Every old holds a line the frontmatter can't have, before any `---`, so it can't also
        // match there; only a body with no such line, sent whole, can. Refused, never misapplied.
        expect((err as Error).message, label).toMatch(/matches more than once/);
        expect(anchorable(lines(c.loaded)), label).toBe(false);
        expect(c.mayCollide, label).toBe(true);
        tally.collided++;
        continue;
      }
      if (c.expected !== null) expect(file, label).toBe(c.expected);
      else {
        expect(file.startsWith(c.frontmatter), label).toBe(true);
        expect(lines(file.slice(c.frontmatter.length)).join("\n"), label).toBe(lines(c.edited).join("\n"));
      }
    }
    // Every kind came up, so none of the checks above passed for lack of cases.
    expect(tally.edits).toBeGreaterThan(10_000);
    expect(tally.unchanged).toBeGreaterThan(100);
    expect(tally.append).toBeGreaterThan(100);
    expect(tally.collided).toBeLessThan(tally.edits / 50);
  });

  it("sends one edit, at most two lines wider than what changed, when every line is distinct (5,000 cases)", { timeout: 30_000 }, () => {
    const next = rng(Number(process.env.EDITS_SEED ?? 1) + 1);
    let checked = 0;
    for (let i = 0; i < 5000; i++) {
      const c = generate(next, true);
      const r = editsFor(c.loaded, c.edited);
      if (r.kind !== "edits") continue;
      checked++;
      const label = JSON.stringify({ case: i, ...c, result: r });
      expect(r.edits, label).toHaveLength(1);
      const [e] = r.edits;
      const removed = lines(c.loaded).filter((l) => !lines(c.edited).includes(l)).length;
      // Lines in `old`, less its anchor: the removed lines and at most one neighbour on each side.
      const body = e!.old.slice(1);
      const inOld = (body.match(/\r\n|\r|\n/g)?.length ?? 0) + (body && !/[\r\n]$/.test(body) ? 1 : 0);
      expect(inOld, label).toBeLessThanOrEqual(removed + 2);
      const file = applyEdits(c.frontmatter + c.loaded, r.edits);
      if (c.expected !== null) expect(file, label).toBe(c.expected);
      else expect(lines(file.slice(c.frontmatter.length)).join("\n"), label).toBe(lines(c.edited).join("\n"));
    }
    expect(checked).toBeGreaterThan(2000);
  });
});
