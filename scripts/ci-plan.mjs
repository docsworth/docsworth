// What CI runs for a change: ci.yml's first job, whose answer the others go by.
//
// Everything `npm test` runs, but for two cases:
// - The change can't reach a suite. Only what `reach` below names is left out: a file it doesn't know needs everything.
// - main, where the pull request's own run passed on exactly this change: from the same files to the same files. Where
//   main moved on in between, it's another change, and two pull requests that each passed can still break each other. And a
//   pull request on top of another's branch tested only what it adds to that one, which may have failed.
//
//   node scripts/ci-plan.mjs       (in GitHub Actions, which its environment tells; anywhere else, it says everything)

import { execFileSync } from "node:child_process";
import { appendFileSync, readFileSync, realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";

/** How many runners take a suite between them, by file. Any other takes one. */
const SHARDS = { "test:core": 3, "test:app": 2 };
/** Core's tests of the repository's own files. They run where the rest of core's needn't. */
const REPO = "test:repo";
/** The suites that a package's files reach. One that isn't here reaches its own alone, `test:<its name>`. */
const PACKAGES = {
  ui: ["test:ui", "test:app", "test:extension"],
  web: ["test:app", "test:extension"], // the extension's tests connect through the built web app
  extension: ["test:extension", "test:app"], // the web app's tests drive Chrome with the extension's helpers
  desktop: [], // desktop.yml, on a Mac
};

/** `npm test`'s suites, as CI's jobs: one made only of others is run as those. */
export function everything(scripts) {
  const parts = (suite) => {
    const runs = scripts[suite].split(" && ").map((run) => /^npm run (test:[a-z]+)$/.exec(run)?.[1]);
    return runs.every(Boolean) ? runs.flatMap(parts) : [suite];
  };
  return parts("test").flatMap((suite) => (SHARDS[suite] ? Array.from({ length: SHARDS[suite] }, (_, i) => `${suite} -- --shard=${i + 1}/${SHARDS[suite]}`) : [suite]));
}

/**
 * The suites a changed file can break, besides the repository's own, or null for all of them. Tried on 2027-01-02: each suite passed
 * with what's left out of it here deleted, but for pro's packed test, which builds the web app, as the `package` job does too.
 */
function reach(file) {
  if (/^(docs\/logo|plugin\/\.claude-plugin\/icon)\.png$/.test(file)) return ["test:extension"]; // whose icons.test.ts draws them again
  const [, name] = /^packages\/([a-z]+)\//.exec(file) ?? [];
  if (name) return PACKAGES[name] ?? [`test:${name}`];
  if (/^(docs|gtm|site)\/|^[\w.-]+\.md$/.test(file)) return [];
  if (/^(plugin|\.claude-plugin)\/|^test\/[\w.-]+\.test\.ts$/.test(file)) return ["test:core"];
  return null;
}

/** The jobs for these changed files, in `every`'s order. */
export function planFor(files, every) {
  const reached = files.map(reach);
  if (!files.length || reached.includes(null)) return every;
  const suites = new Set(reached.flat());
  const jobs = every.filter((job) => suites.has(job.split(" ")[0]));
  // A package nobody has said the reach of, with no suite by its name either.
  if (new Set(jobs.map((job) => job.split(" ")[0])).size < suites.size) return every;
  return suites.has("test:core") ? jobs : [REPO, ...jobs];
}

/** The run that passed on exactly this change for a pull request of this repository's own, if one did. */
export async function passedAs(change, { GITHUB_API_URL, GITHUB_REPOSITORY, GITHUB_TOKEN }, ask = fetch) {
  const actions = async (path) => {
    const r = await ask(`${GITHUB_API_URL}/repos/${GITHUB_REPOSITORY}/actions/${path}`, { headers: { authorization: `Bearer ${GITHUB_TOKEN}`, accept: "application/vnd.github+json" } });
    if (!r.ok) throw new Error(`GitHub answered ${r.status} for ${path}`);
    return r.json();
  };
  for (const { workflow_run: by } of (await actions(`artifacts?name=tested-${change}&per_page=20`)).artifacts) {
    if (by.head_repository_id !== by.repository_id) continue; // a fork's run is its own word
    const run = await actions(`runs/${by.id}`);
    if (run.event === "pull_request" && run.conclusion === "success" && run.path.split("@")[0] === ".github/workflows/ci.yml") return run.html_url;
  }
  return null;
}

async function main() {
  const { env } = process;
  const git = (...args) => execFileSync("git", args, { encoding: "utf8" });
  const every = everything(JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).scripts);
  // A pull request is tested as merged: what it changes is what the merge adds to the branch it's for.
  const since = { pull_request: "HEAD^1", push: env.BEFORE }[env.GITHUB_EVENT_NAME];
  let [jobs, why, change] = [every, "everything", ""];
  try {
    // Both sides' files, each by the one id git has for all of them.
    if (since) change = [since, "HEAD"].map((at) => git("rev-parse", "--verify", `${at}^{tree}`).trim()).join("-");
    const passed = env.GITHUB_EVENT_NAME === "push" && change && (await passedAs(change, env));
    if (passed) [jobs, why] = [[], `this change passed already: ${passed}`];
    else if (since) {
      const files = git("diff", "--name-only", "--no-renames", "-z", since, "HEAD").split("\0").filter(Boolean);
      jobs = planFor(files, every);
      why = jobs === every ? `everything, for ${JSON.stringify(files.find((f) => reach(f) === null) ?? null)}` : `what ${files.length} changed file(s) can reach`;
    }
  } catch (e) {
    why = `everything, since what can be left out couldn't be told: ${e.message}`;
  }
  console.log(`${why}\n${jobs.map((job) => `  ${job}`).join("\n")}`);
  if (env.GITHUB_OUTPUT) appendFileSync(env.GITHUB_OUTPUT, `jobs=${JSON.stringify(jobs)}\nchange=${change}\n`);
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
