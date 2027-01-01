import { readFileSync } from "node:fs";
import { expect, it } from "vitest";

// The README's table is where people find the commands. Five had been added and never put in it.

/** The one it leaves out: only the plugin's `memory-to-pages` skill runs it. */
const NOT_FOR_PEOPLE = ["memory-notes"];

it("the README's table has each command there is, and none that isn't", () => {
  const commands = [...readFileSync("src/cli.ts", "utf8").matchAll(/\bprogram\s*\.command\("([a-z-]+)"\)/g)].map((m) => m[1]!);
  expect(commands).toEqual(expect.arrayContaining(["init", "service", "bench", ...NOT_FOR_PEOPLE])); // each way one is declared is read
  const listed = [...readFileSync("README.md", "utf8").matchAll(/^\| `docsworth ([a-z-]+)/gm)].map((m) => m[1]!);
  expect([...new Set(listed)].sort()).toEqual(commands.filter((c) => !NOT_FOR_PEOPLE.includes(c)).sort());
});
