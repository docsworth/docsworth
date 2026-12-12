import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { type GoldenCase, runAgentSearchCases } from "./agent-search-cases.js";

// Flagged concern 1 of the wiki work (2026-12-10): prefix, typo and phrase matching are for
// people (`ui_search`); the agents' `search`, whose ranking the Legion bench measures, answers
// byte for byte as it did before them. The golden was recorded by scripts/agent-search-golden.ts
// from the commit it names, before the people-only engine existed. This test has no way to
// rewrite it: a change to what agents get is a re-recording, in its own commit, from main.

const golden = JSON.parse(readFileSync("test/fixtures/agent-search.golden.json", "utf8")) as { recorded_at: string; cases: Record<string, GoldenCase> };

describe("the agents' search", () => {
  it("answers every recorded case exactly as before the people-only options", async () => {
    const now = await runAgentSearchCases();
    // The same cases: none dropped, none added without recording.
    expect(Object.keys(now).sort()).toEqual(Object.keys(golden.cases).sort());
    const changed = Object.entries(now)
      .filter(([name, c]) => c.sha256 !== golden.cases[name]!.sha256)
      .map(([name, c]) => ({ name, was: { ids: golden.cases[name]!.ids, scores: golden.cases[name]!.scores }, now: { ids: c.ids, scores: c.scores } }));
    expect(changed.slice(0, 5), `${changed.length} case(s) changed since ${golden.recorded_at.slice(0, 7)}`).toEqual([]);
  }, 120_000);
});
