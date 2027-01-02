import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parse } from "yaml";
// @ts-expect-error a plain script, run by Node alone
import { everything, planFor } from "../scripts/ci-plan.mjs";

const SCRIPTS = (JSON.parse(readFileSync("package.json", "utf8")) as { scripts: Record<string, string> }).scripts;
const EVERY: string[] = everything(SCRIPTS);
const workflow = (name: string) => parse(readFileSync(`.github/workflows/${name}.yml`, "utf8"));

// CI and the release give each of `npm test`'s suites a job of its own instead of running
// `npm test`, so a suite added there, or a shard dropped here, would go unrun with nothing to
// say so. All of `npm test` on one runner took the timing tests past their bounds (the 0.9.0
// release, on a commit CI had passed), so the release runs them as CI does.
it.each<[string, string[]]>([["CI, for a change that needs all of it,", EVERY], ["the release", workflow("release").jobs.test.strategy.matrix.suite]])("%s runs every suite `npm test` runs, each one whole", (_, jobs) => {
  /** A suite made only of others is run as those. */
  const partsOf = (suite: string): string[] => {
    const parts = SCRIPTS[suite]!.split(" && ");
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

it("the release tests the tag on the runners CI tests a pull request on, and leaves nothing out", () => {
  const [ci, release] = [workflow("ci").jobs, workflow("release").jobs];
  expect(release.test.steps).toEqual(ci.test.steps);
  expect(release.test["runs-on"]).toBe(ci.test["runs-on"]);
  expect(release.test.steps.map((s: { run?: string }) => s.run)).toContain("npm run ${{ matrix.suite }}");
  expect([release.test.if, release.test.needs]).toEqual([undefined, "verify"]);
  // CI's own go by the plan, both of them.
  expect(ci.test.strategy).toEqual({ "fail-fast": false, matrix: { suite: "${{ fromJSON(needs.plan.outputs.jobs) }}" } });
  for (const job of [ci.test, ci.package]) expect([job.needs, job.if]).toEqual(["plan", "needs.plan.outputs.jobs != '[]'"]);
  // What main was before the push, which the plan can't know for itself.
  expect(ci.plan.steps.find((s: { id?: string }) => s.id === "plan").env).toEqual({ GITHUB_TOKEN: "${{ github.token }}", BEFORE: "${{ github.event.before }}" });
});

it("a newer push ends a pull request's run, and never one on main", () => {
  expect(workflow("ci").concurrency).toEqual({ group: "ci-${{ github.event.pull_request.number || github.sha }}", "cancel-in-progress": true });
});

it("the Mac job runs for each file outside its package that the app's build and tests read by name", () => {
  const paths: string[] = workflow("desktop").on.pull_request.paths;
  const covered = (file: string) => paths.some((p) => (p.endsWith("/**") ? file.startsWith(p.slice(0, -2)) : p === file));
  const read = ["scripts", "test"].flatMap((dir) =>
    readdirSync(`packages/desktop/${dir}`, { withFileTypes: true }).filter((e) => e.isFile() && /\.(ts|mjs)$/.test(e.name)).flatMap((e) => {
      const text = readFileSync(`packages/desktop/${dir}/${e.name}`, "utf8");
      const imports = [...text.matchAll(/ from "(\.\.\/\.\.\/[^"]+)"/g)].map((m) => join("packages/desktop", dir, m[1]!));
      return [...imports.map((f) => (existsSync(f) ? f : f.replace(/\.js$/, ".ts"))), ...[...text.matchAll(/join\(ROOT, "(examples\/[^"]+)"/g)].map((m) => `${m[1]}/`)];
    }),
  );
  expect(read).toEqual(expect.arrayContaining(["packages/ui/scripts/draw-icon.mjs", "packages/ui/src/shortcuts.ts", "test/team-fixture.ts", "examples/acme/"]));
  expect(read.filter((f) => !covered(f))).toEqual([]);
  // And each is there to change: a path that has moved would never match again.
  expect(paths.filter((p) => !existsSync(p.replace(/\*\*$/, "")))).toEqual([]);
});

describe("what a change needs", () => {
  const CORE = EVERY.filter((job) => job.startsWith("test:core"));
  const APP = EVERY.filter((job) => job.startsWith("test:app"));
  it.each<[string, string[], string[]]>([
    ["docs", ["docs/releasing.md", "README.md", "docs/images/page.webp", "SECURITY.md"], ["test:repo"]],
    ["the web app", ["packages/web/src/app.tsx", "docs/rollout.md"], ["test:repo", ...APP, "test:extension"]],
    ["the shared UI", ["packages/ui/src/theme.css"], ["test:repo", "test:ui", ...APP, "test:extension"]],
    ["the extension", ["packages/extension/src/worker.ts"], ["test:repo", ...APP, "test:extension"]],
    ["the Mac app, which has a workflow of its own", ["packages/desktop/Sources/Docsworth/main.swift"], ["test:repo"]],
    ["the plugin", ["plugin/skills/verify-page/SKILL.md", ".claude-plugin/marketplace.json"], CORE],
    ["a picture of the logo", ["docs/logo.png", "plugin/.claude-plugin/icon.png"], ["test:repo", "test:extension"]],
    ["one of core's tests", ["test/lint.test.ts"], CORE],
    ["one of core's tests and the web app", ["test/lint.test.ts", "packages/web/src/app.tsx"], [...CORE, ...APP, "test:extension"]],
    // Anything else, however small, and whatever is beside it.
    ["core", ["src/core/gate.ts"], EVERY],
    ["core, among docs", ["docs/rollout.md", "src/cli.ts", "README.md"], EVERY],
    ["what the tests share", ["test/helpers.ts"], EVERY],
    ["the lockfile", ["package-lock.json"], EVERY],
    ["a workflow", [".github/workflows/ci.yml"], EVERY],
    ["the example, whose pages are markdown too", ["examples/acme/README.md"], EVERY],
    ["a template", ["templates/config/teams.yaml"], EVERY],
    ["a file of a kind that isn't known", ["new-folder/file.txt"], EVERY],
    ["a package that has no suite by its name", ["packages/new/src/index.ts"], EVERY],
    ["nothing at all", [], EVERY],
  ])("%s", (_, files, jobs) => {
    expect(planFor(files, EVERY)).toEqual(jobs);
  });

  it("a package with a suite by its name runs that one", () => {
    expect(planFor(["packages/other/src/index.ts"], [...EVERY, "test:other"])).toEqual(["test:repo", "test:other"]);
  });
});

// Where docs or a package alone changed, `test:repo` is all that runs of core's.
it("test:repo has each of core's tests that reads the docs or a package by name, and only tests there are", () => {
  const [, listed] = /^npm run test:core -- (.+)$/.exec(SCRIPTS["test:repo"]!)!;
  const files = readdirSync("test").filter((f) => f.endsWith(".test.ts")).map((f) => `test/${f}`);
  const reads = files.filter((f) => /\b(?:readFileSync|readdirSync)\((?:new URL\()?["`](?:\.\.\/)?(?:docs\/|packages\b|[A-Z]+\.md)/.test(readFileSync(f, "utf8")));
  expect(reads).toEqual(expect.arrayContaining(["test/readme-commands.test.ts", "test/ci-workflow.test.ts"])); // this one: the Mac job's list
  expect(listed!.split(" ")).toEqual(expect.arrayContaining(reads));
  expect(files).toEqual(expect.arrayContaining(listed!.split(" ")));
});

// The script as GitHub runs it: in a checkout, told of the event by its environment.
describe("the plan, in a checkout", () => {
  let dir = "";
  let api: Server;
  /** What GitHub's API answers, by path; 500 for what isn't here. */
  let answers: Record<string, unknown> = {};
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=T", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args], { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  const commit = (files: Record<string, string>) => {
    for (const [f, text] of Object.entries(files)) {
      mkdirSync(dirname(join(dir, f)), { recursive: true });
      writeFileSync(join(dir, f), text);
    }
    git("add", "-A");
    git("commit", "-qm", "c");
    return git("rev-parse", "HEAD");
  };
  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), "docsworth-ci-plan-"));
    answers = {};
    api = createServer((req, res) => {
      const found = req.headers.authorization === "Bearer t" ? answers[req.url!] : undefined;
      res.writeHead(found ? 200 : 500).end(JSON.stringify(found ?? {}));
    });
    await new Promise<void>((r) => api.listen(0, "127.0.0.1", r));
    git("init", "-qb", "main");
    commit({ "package.json": readFileSync("package.json", "utf8"), "scripts/ci-plan.mjs": readFileSync("scripts/ci-plan.mjs", "utf8"), "src/a.ts": "1", "docs/a.md": "1" });
  });
  afterEach(async () => {
    await new Promise((r) => api.close(r));
    rmSync(dir, { recursive: true, force: true });
  });

  async function plan(event: string, env: Record<string, string> = {}): Promise<{ jobs: string[]; change: string; said: string }> {
    const output = join(dir, ".git/output");
    writeFileSync(output, "");
    const child = spawn(process.execPath, ["scripts/ci-plan.mjs"], {
      cwd: dir,
      env: { PATH: process.env.PATH, GITHUB_EVENT_NAME: event, GITHUB_OUTPUT: output, GITHUB_TOKEN: "t", GITHUB_REPOSITORY: "o/r", GITHUB_API_URL: `http://127.0.0.1:${(api.address() as AddressInfo).port}`, ...env },
      stdio: ["ignore", "pipe", "inherit"],
    });
    let said = "";
    child.stdout.on("data", (d) => (said += d));
    expect(await new Promise((r) => child.on("close", r))).toBe(0);
    const [, jobs, change] = /^jobs=(.+)\nchange=(.*)\n$/.exec(readFileSync(output, "utf8"))!;
    return { jobs: JSON.parse(jobs!), change: change!, said };
  }
  /** A change, as a run's name for it has it: the files before and after. */
  const changeOf = (from: string, to = "HEAD") => `${git("rev-parse", `${from}^{tree}`)}-${git("rev-parse", `${to}^{tree}`)}`;
  const asked = (change: string) => `/repos/o/r/actions/artifacts?name=tested-${change}&per_page=20`;
  /** A pull request's run that tested `change`, as the API tells of it. */
  const ran = (change: string, run: object = {}, from = 1) => {
    answers[asked(change)] = { artifacts: [{ workflow_run: { id: 7, repository_id: 1, head_repository_id: from } }] };
    answers["/repos/o/r/actions/runs/7"] = { event: "pull_request", conclusion: "success", path: ".github/workflows/ci.yml", html_url: "https://github.test/runs/7", ...run };
  };

  it("a pull request: what its merge adds to main, not what main has got since", async () => {
    git("switch", "-qc", "change");
    commit({ "docs/a.md": "2" });
    git("switch", "-q", "main");
    commit({ "src/a.ts": "2" });
    git("merge", "-q", "--no-ff", "-m", "merge", "change");
    const { jobs, change, said } = await plan("pull_request");
    expect([jobs, change]).toEqual([["test:repo"], changeOf("HEAD^1")]);
    expect(said).toContain("what 1 changed file(s) can reach");
  });

  it("a file moved out of core needs everything: where it was counts too", async () => {
    git("switch", "-qc", "change");
    git("mv", "src/a.ts", "docs/b.md");
    git("commit", "-qm", "c");
    git("switch", "-q", "main");
    git("merge", "-q", "--no-ff", "-m", "merge", "change");
    expect((await plan("pull_request")).jobs).toEqual(EVERY);
  });

  it("main: every commit of the push, and nothing where a pull request passed on the same change", async () => {
    const before = git("rev-parse", "HEAD");
    commit({ "src/a.ts": "2" });
    commit({ "docs/a.md": "2" });
    answers[asked(changeOf(before))] = { artifacts: [] };
    expect(await plan("push", { BEFORE: before })).toMatchObject({ jobs: EVERY, change: changeOf(before), said: expect.stringContaining('everything, for "src/a.ts"') });
    ran(changeOf(before));
    expect(await plan("push", { BEFORE: before })).toMatchObject({ jobs: [], said: expect.stringContaining("this change passed already: https://github.test/runs/7") });
    // The same run says nothing of another change: main moved on, or something was added to the merge.
    commit({ "src/a.ts": "3" });
    answers[asked(changeOf("HEAD^"))] = { artifacts: [] };
    expect((await plan("push", { BEFORE: "HEAD^" })).jobs).toEqual(EVERY);
  });

  it("main runs everything where only a pull request on top of another's branch passed: it tested what it adds, not what's under it", async () => {
    const before = git("rev-parse", "HEAD");
    const under = commit({ "src/a.ts": "broken" });
    git("switch", "-qc", "on-top");
    commit({ "docs/a.md": "2" });
    git("switch", "-q", "main");
    git("merge", "-q", "--no-ff", "-m", "merge", "on-top");
    const onTop = await plan("pull_request");
    expect([onTop.jobs, onTop.change]).toEqual([["test:repo"], changeOf(under)]);
    ran(onTop.change);
    // Both then reach main at once: the same files in the end, from others.
    answers[asked(changeOf(before))] = { artifacts: [] };
    expect((await plan("push", { BEFORE: before })).jobs).toEqual(EVERY);
  });

  it("a file's name can't write a line of its own in the log, where GitHub reads commands", async () => {
    const before = git("rev-parse", "HEAD");
    commit({ "src/x\n::error::y.ts": "1" });
    answers[asked(changeOf(before))] = { artifacts: [] };
    const { jobs, said } = await plan("push", { BEFORE: before });
    expect([jobs, said.split("\n").filter((l) => l.startsWith("::"))]).toEqual([EVERY, []]);
  });

  it.each<[string, object, number?]>([
    ["failed", { conclusion: "failure" }],
    ["was cancelled by a newer push", { conclusion: "cancelled" }],
    ["hasn't ended", { conclusion: null }],
    ["was of another workflow", { path: ".github/workflows/desktop.yml" }],
    ["was main's own", { event: "push" }],
    ["was a fork's", {}, 2],
  ])("main runs what a pull request's run that %s had", async (_, run, from) => {
    const before = git("rev-parse", "HEAD");
    commit({ "docs/a.md": "2" });
    ran(changeOf(before), run, from);
    expect((await plan("push", { BEFORE: before })).jobs).toEqual(["test:repo"]);
  });

  it("everything, where it can't be told: GitHub doesn't answer, main was rewritten, or someone asks for a run", async () => {
    const before = git("rev-parse", "HEAD");
    commit({ "docs/a.md": "2" });
    const unanswered = await plan("push", { BEFORE: before });
    expect([unanswered.jobs, unanswered.said]).toEqual([EVERY, expect.stringContaining("couldn't be told: GitHub answered 500")]);
    answers[asked(changeOf(before))] = { artifacts: [] };
    expect((await plan("push", { BEFORE: "0".repeat(40) })).jobs).toEqual(EVERY);
    expect((await plan("workflow_dispatch")).jobs).toEqual(EVERY);
    // Not told what main was: a run that names no change isn't this one's.
    answers["/repos/o/r/actions/artifacts?name=tested-&per_page=20"] = { artifacts: [{ workflow_run: { id: 7, repository_id: 1, head_repository_id: 1 } }] };
    answers["/repos/o/r/actions/runs/7"] = { event: "pull_request", conclusion: "success", path: ".github/workflows/ci.yml" };
    expect((await plan("push")).jobs).toEqual(EVERY);
  });
});
