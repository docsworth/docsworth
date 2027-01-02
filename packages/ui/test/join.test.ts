import { describe, expect, it } from "vitest";
import { type Form, isClash, joined, joinFields, joinText, linesOf, type Part, type Take, takesFor } from "../src/join.js";

// Someone's change and someone else's, made to one text (../src/join.ts). The random cases say what the
// joined text must be from the changes as they were made, never from how the join finds them.

const clashes = (parts: readonly Part[]) => parts.filter(isClash).map((c) => ({ mine: c.mine, now: c.now, line: c.line }));
const text = (...lines: string[]) => lines.join("\n");
const BASE = text("# Deploy", "", "1. Soak for 30 minutes.", "2. Promote.", "3. Watch the graphs.", "", "Ask #platform.", "");

describe("joinText", () => {
  it("takes what only one of them changed, from each", () => {
    const parts = joinText(BASE, BASE.replace("30 minutes", "45 minutes"), BASE.replace("Ask #platform.", "Ask #platform-help.\n\nOr page them."));
    expect(clashes(parts)).toEqual([]);
    expect(joined(parts)).toBe(BASE.replace("30 minutes", "45 minutes").replace("Ask #platform.", "Ask #platform-help.\n\nOr page them."));
  });

  it("joins changes to neighbouring steps, and a line added beside a changed one", () => {
    const mine = BASE.replace("1. Soak for 30 minutes.", "1. Soak for an hour.");
    const now = BASE.replace("2. Promote.", "2. Promote slowly.");
    expect([clashes(joinText(BASE, mine, now)), joined(joinText(BASE, mine, now))]).toEqual([[], mine.replace("2. Promote.", "2. Promote slowly.")]);
    const added = BASE.replace("2. Promote.\n", "2. Promote.\n   Slowly.\n");
    expect(joined(joinText(BASE, added, now))).toBe(BASE.replace("2. Promote.\n", "2. Promote slowly.\n   Slowly.\n"));
  });

  it("keeps apart what both changed, with where that is in the page now", () => {
    const parts = joinText(BASE, BASE.replace("30 minutes", "45 minutes"), `Read first.\n${BASE.replace("30 minutes", "10 minutes")}`);
    expect(clashes(parts)).toEqual([{ mine: ["1. Soak for 45 minutes."], now: ["1. Soak for 10 minutes."], line: 4 }]);
    const as = (take: Take) => joined(parts, [take]);
    expect(as("now")).toBe(`Read first.\n${BASE.replace("30 minutes", "10 minutes")}`);
    expect(as("mine")).toBe(`Read first.\n${BASE.replace("30 minutes", "45 minutes")}`);
    expect(as("both")).toBe(`Read first.\n${BASE.replace("1. Soak for 30 minutes.", "1. Soak for 10 minutes.\n1. Soak for 45 minutes.")}`);
  });

  it("asks where one took out what the other changed", () => {
    expect(clashes(joinText(BASE, BASE.replace("2. Promote.\n", ""), BASE.replace("2. Promote.", "2. Promote slowly.")))).toEqual([{ mine: [], now: ["2. Promote slowly."], line: 4 }]);
  });

  it("asks where both added at one place, and not where both added the same", () => {
    const add = (line: string) => BASE.replace("3. Watch the graphs.\n", `3. Watch the graphs.\n${line}\n`);
    expect(clashes(joinText(BASE, add("4. Tell support."), add("4. Close the ticket.")))).toEqual([{ mine: ["4. Tell support."], now: ["4. Close the ticket."], line: 6 }]);
    expect(joinText(BASE, add("4. Tell support."), add("4. Tell support."))).toEqual([{ lines: linesOf(add("4. Tell support.")) }]);
    // The same, then one more of one's own: only that is asked about.
    expect(clashes(joinText(BASE, add("4. Tell support."), add("4. Tell support.\n5. Close the ticket.")))).toEqual([{ mine: [], now: ["5. Close the ticket."], line: 7 }]);
  });

  it("asks where one added inside what the other wrote again, or took out", () => {
    const now = text("A", "B", "N", "C", "D");
    expect(clashes(joinText("A\nB\nC\nD", "A\nX\nY\nD", now))).toEqual([{ mine: ["X", "Y"], now: ["B", "N", "C"], line: 2 }]);
    expect(clashes(joinText("A\nB\nC\nD", "A\nD", now))).toEqual([{ mine: [], now: ["B", "N", "C"], line: 2 }]);
  });

  it("asks where both add at the edge of what one of them changed, so nothing is there twice unasked", () => {
    const [mine, now] = ["- a\n- b2\n- c\n- d", "- a\n- b\n- c\n- d"];
    expect(clashes(joinText("- a\n- b\n- d", mine, now))).toEqual([{ mine: ["- b2"], now: ["- b"], line: 2 }]);
    expect(clashes(joinText("- a\n- b\n- d", now, mine))).toEqual([{ mine: ["- b"], now: ["- b2"], line: 2 }]);
    // Before it, too; and where each changed one of two neighbours and added between them.
    expect(clashes(joinText("- a\n- b", "- a\n- new\n- b2", "- a\n- other\n- b"))).toHaveLength(1);
    expect(clashes(joinText("- a\n- b", "- a2\n- new\n- b", "- a\n- other\n- b2"))).toHaveLength(1);
    // One that adds none meets one that does in only one order.
    expect(joined(joinText("- a\n- b", "- a2\n- b", "- a\n- new\n- b"))).toBe("- a2\n- new\n- b");
  });

  it("reads any line ending, and a page's last line with or without one", () => {
    const parts = joinText(BASE.replace(/\n/g, "\r\n"), BASE.replace("30", "45"), BASE.replace(/\n/g, "\r\n").replace("graphs", "dashboards"));
    expect(joined(parts)).toBe(BASE.replace("30", "45").replace("graphs", "dashboards"));
    expect(joined(joinText("a\nb", "a\nb\n", "A\nb"))).toBe("A\nb\n");
    expect(joined(joinText("", "mine", ""))).toBe("mine");
    expect(clashes(joinText("", "mine", "now"))).toEqual([{ mine: ["mine"], now: ["now"], line: 1 }]);
  });

  /** mulberry32, so a failure prints a case that can be run again (JOIN_SEED). */
  function rng(seed: number) {
    let a = seed >>> 0;
    return () => {
      a = (a + 0x6d2b79f5) >>> 0;
      let t = Math.imul(a ^ (a >>> 15), a | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }
  const CASES = Number(process.env.JOIN_CASES ?? 4000);
  const SEED = Number(process.env.JOIN_SEED ?? 1);

  it(`gives the page with both changes made, whoever is whom, where no line is changed by both (${CASES} random pages)`, { timeout: 60_000 }, () => {
    const next = rng(SEED);
    for (let i = 0; i < CASES; i++) {
      const [mine, now, both, base] = [[], [], [], []] as [string[], string[], string[], string[]];
      const either = () => (next() < 0.5 ? mine : now);
      let n = 0;
      let last: string[] | null = null; // whose text has the line before this one otherwise
      // Before each line one of them may add some, and one may change it or take it out. Neither adds beside what
      // they changed, nor inside what the other did: those are to one place. No two lines are the same, so there's
      // one way to tell what was changed.
      for (let l = Math.floor(next() * 14); l >= 0; l--) {
        const line = `line ${n++}`;
        const [adds, changes, r] = [either(), either(), next()];
        const added: boolean = last !== adds && next() < 0.25;
        if (added) {
          const lines = Array.from({ length: 1 + Math.floor(next() * 2) }, () => `added ${n++}`);
          for (const t of [adds, both]) t.push(...lines);
        }
        base.push(line);
        const changed: boolean = r < 0.35 && !(added && (changes === adds || changes === last));
        last = changed ? changes : null;
        for (const t of [mine, now, both]) {
          if (!changed || (t !== changes && t !== both)) t.push(line);
          else if (r < 0.2) t.push(`${line}, changed`);
        }
      }
      for (const t of [mine, now, both, base]) t.push("end"); // even an empty text has a line
      const [b, m, h, want] = [base, mine, now, both].map((t) => t.join("\n")) as [string, string, string, string];
      const label = `case ${i} of seed ${SEED}: ${JSON.stringify({ base, mine, now })}`;
      const parts = joinText(b, m, h);
      expect(clashes(parts), label).toEqual([]);
      expect(joined(parts), label).toBe(want);
      expect(joined(joinText(b, h, m)), label).toBe(want);
    }
  });

  it(`loses no line either wrote and adds none, on pages whose lines repeat (${CASES} random pages)`, { timeout: 60_000 }, () => {
    const next = rng(SEED + 1);
    const POOL = ["", "", "- item", "1. Step", "# Heading", "Words.", "```", "| a | b |", "---"];
    const pick = <T,>(xs: readonly T[]) => xs[Math.floor(next() * xs.length)]!;
    let asked = 0;
    for (let i = 0; i < CASES; i++) {
      const base = Array.from({ length: 1 + Math.floor(next() * 12) }, () => pick(POOL));
      let n = 0;
      const change = (who: string) => {
        const out: string[] = [];
        for (const line of base) {
          const r = next();
          if (r < 0.1) out.push(next() < 0.5 ? pick(POOL) : `${who} ${n++}`);
          if (r < 0.9) out.push(r > 0.75 ? `${line} ${who} ${n++}` : line);
        }
        return out;
      };
      const [mine, now] = [change("mine"), change("now")];
      const [b, m, h] = [base, mine, now].map((t) => t.join("\n")) as [string, string, string];
      const label = `case ${i} of seed ${SEED + 1}: ${JSON.stringify({ base, mine, now })}`;
      const parts = joinText(b, m, h);
      const k = clashes(parts).length;
      asked += k ? 1 : 0;
      const as = (p: Take) => linesOf(joined(parts, Array<Take>(k).fill(p)));
      // Everything either of them wrote is there, once, if both are kept; and nothing else is.
      const own = (lines: string[]) => lines.filter((l) => /(?:mine|now) \d+$/.test(l)).sort();
      expect(own(as("both")), label).toEqual(own([...mine, ...now]));
      const known = new Set([...base, ...mine, ...now, ""]);
      expect(as("both").filter((l) => !known.has(l)), label).toEqual([]);
      // Their side everywhere has all of theirs; my own, all of mine.
      expect(own(as("now")).filter((l) => l.includes("now")), label).toEqual(own(now));
      expect(own(as("mine")).filter((l) => l.includes("mine")), label).toEqual(own(mine));
      // One of them having changed nothing, it's the other's.
      expect(joined(joinText(b, m, b)), label).toBe(m === "" ? "" : m);
      expect(joined(joinText(b, b, h)), label).toBe(h);
      expect(joinText(b, m, m).filter(isClash), label).toEqual([]);
    }
    expect(asked).toBeGreaterThan(CASES / 20); // and some of them did clash
  });
});

describe("takesFor", () => {
  const HOLDS = "See the [restricted page].";
  const of = (mine: string[], now: string[]) => takesFor({ mine, now, line: 1 });
  it("offers only what can be saved: a line that links to a page the reader can't see is neither put in nor taken out", () => {
    expect(of(["a"], ["b"])).toEqual(["now", "mine", "both"]);
    expect(of(["a"], [HOLDS])).toEqual(["now", "both"]);
    expect(of([HOLDS, "a"], ["b"])).toEqual(["now"]);
    expect(of([HOLDS, "a"], [HOLDS, "b"])).toEqual(["now"]);
  });
  it("offers no both where one side has nothing", () => {
    expect(of([], ["b"])).toEqual(["now", "mine"]);
    expect(of(["a"], [])).toEqual(["now", "mine"]);
    expect(of([], [HOLDS])).toEqual(["now"]);
  });
});

describe("joinFields", () => {
  const LOADED: Form = { title: "Deploy", type: "runbook", status: "canonical", review_every: "90d", description: "How to.", source_of_truth: "", path: "runbooks/deploy.md" };
  it("takes each field either changed, and asks about one both did", () => {
    expect(joinFields(LOADED, { ...LOADED, title: "Deploying", description: "" }, { ...LOADED, status: "draft", description: "How to ship." })).toEqual({
      form: { ...LOADED, title: "Deploying", status: "draft", description: "" },
      clashes: ["description"],
      lost: [],
    });
  });
  it("asks about nothing both set alike, spaces aside", () => {
    expect(joinFields(LOADED, { ...LOADED, title: "Deploying " }, { ...LOADED, title: "Deploying" })).toEqual({ form: { ...LOADED, title: "Deploying" }, clashes: [], lost: [] });
  });
  it("keeps the page's where the field can't be changed here now, and says which of theirs that drops", () => {
    expect(joinFields(LOADED, { ...LOADED, title: "Deploying" }, { ...LOADED, title: "See [restricted page]" }, ["title", "description"])).toEqual({ form: { ...LOADED, title: "See [restricted page]" }, clashes: [], lost: ["title"] });
  });
});
