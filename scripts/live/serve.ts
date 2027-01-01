// Live check for `docsworth serve`: the real CLI, over HTTP,
// against the real GitHub scratch repo that `live:github` seeds. It opens draft_page PRs
// and an append PR, checks that they target new docsworth/ branches and leave main as it
// was, then closes them and deletes their branches: scratch PRs are never merged.
// draft_page's names are checked against real GitHub: a second draft of a title is numbered
// past the first's open PR, and a page main has that the clone doesn't (removed from it before
// serve starts) is read from main, so a draft of its name is numbered too. And a file a page describes
// is named by its path alone: the commit found for it is held against git's own first-parent history.
import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { GitHubClient } from "../../src/core/github.js";
import { resolveToken } from "../../src/core/identity.js";
import { check, done, loadEnv, scratchRepo } from "./env.js";

loadEnv();
const token = resolveToken();
if (!token) {
  console.log("SKIPPED: no GitHub token (GITHUB_TOKEN, GH_TOKEN or `gh auth login`)");
  process.exit(0);
}
const repo = scratchRepo();
const gh = new GitHubClient(token);
const GH_CREDS = ["-c", "credential.helper=", "-c", "credential.helper=!gh auth git-credential"];

const mainSha = await gh.getBranchSha(repo, "main").catch(() => null);
if (!mainSha) {
  console.log(`SKIPPED: ${repo} has no main branch yet; run \`npm run live:github\` first, which seeds it`);
  process.exit(0);
}

const work = mkdtempSync(join(tmpdir(), "docsworth-live-serve-"));
const state = mkdtempSync(join(tmpdir(), "docsworth-live-state-"));
let child: ChildProcess | undefined;
const opened: { number: number; branch: string }[] = [];
try {
  execFileSync("git", [...GH_CREDS, "clone", "-q", `https://github.com/${repo}.git`, work], { stdio: "pipe" });
  // A stale clone: one runbook main has is gone from it. One whose file isn't named for its id, so
  // only reading main's page for its id can tell its name is taken.
  const runbooks = join(work, "knowledge/runbooks");
  const hidden = readdirSync(runbooks)
    .filter((f) => f.endsWith(".md") && f !== "deploy-production.md")
    .map((f) => ({ file: f, id: /^id: (rb-[a-z0-9-]+)$/m.exec(readFileSync(join(runbooks, f), "utf8"))?.[1] }))
    .find((p) => p.id && p.id.slice(3) !== p.file.replace(/\.md$/, "") && p.id.length <= 43);
  if (!hidden?.id) throw new Error(`${repo} has no runbook whose file isn't named for its id; reseed it with \`npm run live:github\``);
  rmSync(join(runbooks, hidden.file));
  // The real entry point, as a person starts it. The token stays in the environment.
  child = spawn(process.execPath, ["--import", "tsx", resolve("src/cli.ts"), "serve", work, "--port", "0"], {
    env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", GITHUB_TOKEN: token, XDG_STATE_HOME: state },
    stdio: ["ignore", "ignore", "pipe"],
  });
  const url = await new Promise<URL>((ok, fail) => {
    let err = "";
    child!.stderr!.on("data", (d: Buffer) => {
      err += d;
      const m = / at (http:\/\/127\.0\.0\.1:\d+\/#t=[A-Za-z0-9_-]{43})\n/.exec(err);
      if (m) ok(new URL(m[1]!));
    });
    child!.on("close", (code) => fail(new Error(`serve exited ${code}: ${err.replace(/#t=\S+/g, "#t=<token>")}`)));
  });
  check("serve starts in GitHub mode and prints its URL", url.hostname === "127.0.0.1", url.origin);

  const transport = new StreamableHTTPClientTransport(new URL("/mcp", url), { requestInit: { headers: { authorization: `Bearer ${url.hash.slice(3)}` } } });
  const client = new Client({ name: "docsworth-live-serve", version: "0" });
  await client.connect(transport);
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const r = await client.callTool({ name, arguments: args });
    return { isError: Boolean(r.isError), data: r.structuredContent as Record<string, any> };
  };

  const caps = await call("ui_capabilities");
  check("ui_capabilities says writes work", caps.data?.writes === true && caps.data?.mode === "github", JSON.stringify({ mode: caps.data?.mode, writes: caps.data?.writes, writes_off: caps.data?.writes_off }));

  // A title new to this run, so no PR left from another run claims its name.
  const title = `Live serve check ${new Date().toISOString().replace(/\D/g, "").slice(0, 14)}`;
  const stem = `rb-${title.toLowerCase().replace(/ /g, "-")}`;
  const drafted = async (t: string) => {
    const r = await call("draft_page", {
      type: "runbook",
      title: t,
      owner_team: "platform",
      body: `# ${t}\n\nOpened by \`npm run live:serve\`. Safe to close.\n`,
      source_url: "https://example.com/live-serve",
      reason: "live:serve check (closed by the script)",
    });
    if (!r.isError) opened.push({ number: r.data.pr_number, branch: r.data.branch });
    return r;
  };
  const draft = await drafted(title);
  check("draft_page opened a draft PR on a docsworth/draft/ branch, named from the title", !draft.isError && draft.data.id === stem && draft.data.branch.startsWith(`docsworth/draft/${stem}-`), draft.isError ? JSON.stringify(draft.data.error) : `${draft.data.id} ${draft.data.pr_url}`);
  const again = await drafted(title);
  check("a second draft of the title is numbered past the first's open PR", !again.isError && again.data.id === `${stem}-2`, again.isError ? JSON.stringify(again.data.error) : again.data.id);
  // The title whose name is the hidden runbook's id: main has it, the clone doesn't.
  const stale = await drafted(hidden.id.slice(3).replace(/-/g, " "));
  check(`a draft named for a page main has and the clone doesn't (${hidden.id}) is numbered past it`, !stale.isError && stale.data.id === `${hidden.id}-2`, stale.isError ? JSON.stringify(stale.data.error) : stale.data.id);

  // A file in another repository, public so any token reads it, with a history of merge commits: named
  // on a new page as it is now, and on one verified weeks ago as it stood that day.
  const file = { repo: "cli/cli", path: "README.md" };
  const history = mkdtempSync(join(tmpdir(), "docsworth-live-history-"));
  try {
    execFileSync("git", ["clone", "-q", "--bare", "--filter=tree:0", `https://github.com/${file.repo}.git`, history], { stdio: "pipe" });
    const stood = (...args: string[]) => execFileSync("git", ["-C", history, "rev-list", "--first-parent", "-1", ...args, "HEAD"], { encoding: "utf8" }).trim();
    const describes = await call("draft_page", { type: "runbook", title: `${title} describes`, owner_team: "platform", body: "# A page about a file\n\nSafe to close.\n", reason: "live:serve check (closed by the script)", sources: [file] });
    if (!describes.isError) opened.push({ number: describes.data.pr_number, branch: describes.data.branch });
    check("draft_page names a file by its path, at its repository's newest commit", describes.data?.sources?.named?.[0]?.commit === stood(), JSON.stringify(describes.isError ? describes.data.error : describes.data.sources));
    const day = (await call("ui_page", { id: "rb-deploy-prod" })).data.last_verified as string;
    const then = stood(`--until=${day}T23:59:59Z`) || stood();
    const edited = await call("propose_edit", { id: "rb-deploy-prod", frontmatter: { sources: { add: [file] } }, reason: "live:serve check (closed by the script)" });
    if (!edited.isError) opened.push({ number: edited.data.pr_number, branch: edited.data.branch });
    check(`propose_edit names it as it stood on the page's verified day (${day})`, edited.data?.sources?.named?.[0]?.commit === then, JSON.stringify(edited.isError ? edited.data.error : edited.data.sources));
    const refused = await Promise.all(["docsworth/no-such-repository", "docsworth-pro/pro-that-is-not-there"].map((r) => call("propose_edit", { id: "rb-deploy-prod", frontmatter: { sources: { add: [{ repo: r, path: "README.md" }] } }, reason: "r" })));
    check("a repository that isn't there is refused, and nothing is opened", refused.every((r) => r.isError && r.data.error.code === "invalid"), JSON.stringify(refused[0]!.data.error));
  } finally {
    rmSync(history, { recursive: true, force: true });
  }

  const append = await call("propose_edit", { id: "rb-deploy-prod", append: "## Live serve check\n\nAdded by `npm run live:serve`. Safe to close.", reason: "live:serve check (closed by the script)" });
  if (!append.isError) opened.push({ number: append.data.pr_number, branch: append.data.branch });
  check("propose_edit append opened a PR on a docsworth/propose/ branch", !append.isError && /^docsworth\/propose\/rb-deploy-prod-/.test(append.data.branch), append.isError ? JSON.stringify(append.data.error) : append.data.pr_url);

  if (!draft.isError) {
    const { data: pr } = await gh.request<{ draft: boolean; base: { ref: string }; head: { ref: string } }>("GET", `/repos/${repo}/pulls/${draft.data.pr_number}`);
    check("the draft PR is a draft against main", pr.draft === true && pr.base.ref === "main" && pr.head.ref === draft.data.branch);
  }
  check("main is where it was", (await gh.getBranchSha(repo, "main")) === mainSha);
  await client.close();
} finally {
  child?.kill("SIGTERM");
  // Scratch PRs are never merged: close each and delete its branch.
  for (const pr of opened) {
    await gh.request("PATCH", `/repos/${repo}/pulls/${pr.number}`, { state: "closed" }).catch((e: Error) => console.log(`could not close #${pr.number}: ${e.message}`));
    await gh.deleteBranch(repo, pr.branch).catch((e: Error) => console.log(`could not delete ${pr.branch}: ${e.message}`));
  }
  if (opened.length) console.log(`closed ${opened.map((p) => `#${p.number}`).join(", ")} and deleted their branches`);
  rmSync(work, { recursive: true, force: true });
  rmSync(state, { recursive: true, force: true });
}
done();
