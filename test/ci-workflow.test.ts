import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { parse } from "yaml";

// CI gives each of `npm test`'s suites a job of its own instead of running `npm test`, so a
// suite added there, or a shard dropped here, would go unrun in CI with nothing to say so.
it("CI runs every suite `npm test` runs, each one whole", () => {
  const { scripts } = JSON.parse(readFileSync("package.json", "utf8")) as { scripts: Record<string, string> };
  const { test } = parse(readFileSync(".github/workflows/ci.yml", "utf8")).jobs;
  const jobs: string[] = test.strategy.matrix.suite;
  expect(test.steps.map((s: { run?: string }) => s.run)).toContain("npm run ${{ matrix.suite }}");

  const suites = scripts.test!.split(" && ").map((s) => s.replace(/^npm run /, ""));
  expect(jobs).toEqual(
    suites.flatMap((suite) => {
      const shards = jobs.filter((j) => j.split(" ")[0] === suite).length;
      return shards < 2 ? [suite] : Array.from({ length: shards }, (_, i) => `${suite} -- --shard=${i + 1}/${shards}`);
    }),
  );
});
