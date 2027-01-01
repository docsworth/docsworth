import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { parse } from "yaml";

// CI and the release give each of `npm test`'s suites a job of its own instead of running
// `npm test`, so a suite added there, or a shard dropped here, would go unrun with nothing to
// say so. All of `npm test` on one runner took the timing tests past their bounds (the 0.9.0
// release, on a commit CI had passed), so the release runs them as CI does.
it.each(["ci", "release"])("%s runs every suite `npm test` runs, each one whole", (workflow) => {
  const { scripts } = JSON.parse(readFileSync("package.json", "utf8")) as { scripts: Record<string, string> };
  const { test } = parse(readFileSync(`.github/workflows/${workflow}.yml`, "utf8")).jobs;
  const jobs: string[] = test.strategy.matrix.suite;
  expect(test.steps.map((s: { run?: string }) => s.run)).toContain("npm run ${{ matrix.suite }}");

  /** A suite made only of others is run as those. */
  const partsOf = (suite: string): string[] => {
    const parts = scripts[suite]!.split(" && ");
    return parts.every((p) => /^npm run test:[a-z]+$/.test(p)) ? parts.flatMap((p) => partsOf(p.replace(/^npm run /, ""))) : [suite];
  };
  const suites = partsOf("test");
  expect(suites).toContain("test:extension"); // `test:web` was taken apart
  expect(jobs).toEqual(
    suites.flatMap((suite) => {
      const shards = jobs.filter((j) => j.split(" ")[0] === suite).length;
      return shards < 2 ? [suite] : Array.from({ length: shards }, (_, i) => `${suite} -- --shard=${i + 1}/${shards}`);
    }),
  );
});

it("the release tests the tag on the runners CI tests a pull request on", () => {
  const job = (workflow: string) => parse(readFileSync(`.github/workflows/${workflow}.yml`, "utf8")).jobs.test;
  const [ci, release] = [job("ci"), job("release")];
  expect(release.strategy).toEqual(ci.strategy);
  expect(release.steps).toEqual(ci.steps);
  expect(release["runs-on"]).toBe(ci["runs-on"]);
});
