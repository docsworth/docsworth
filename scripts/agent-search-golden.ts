// Records what the agents' `search` answers to every case in test/agent-search-cases.ts, into
// test/fixtures/agent-search.golden.json, which test/agent-search-unchanged.test.ts holds the
// code to. Run it only from a commit whose engine is the one agents are measured on: main, or the
// merge-base a branch rebased onto, in a clean worktree. It records that commit, and refuses a
// tree with changes under src/, so a golden can't be taken from code that isn't committed.
//
//   npx tsx scripts/agent-search-golden.ts
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { runAgentSearchCases } from "../test/agent-search-cases.js";

const OUT = "test/fixtures/agent-search.golden.json";

const changed = execFileSync("git", ["status", "--porcelain", "--", "src"], { encoding: "utf8" }).trim();
if (changed) {
  process.stderr.write(`agent-search-golden: src/ has changes; record from a clean commit:\n${changed}\n`);
  process.exit(1);
}
const commit = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim();
const cases = await runAgentSearchCases();
mkdirSync("test/fixtures", { recursive: true });
writeFileSync(OUT, `${JSON.stringify({ recorded_at: commit, cases }, null, 1)}\n`);
console.log(`agent-search-golden: ${Object.keys(cases).length} cases from ${commit.slice(0, 7)} → ${OUT}`);
