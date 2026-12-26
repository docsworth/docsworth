// Live check for comments: the real GitHub scratch repo that `live:github` seeds. It drives
// `ui_comment` and `ui_comments` as `docsworth serve` does, on a fresh clone, as the token's own
// account: writes a comment (the branch created at a root commit), replies, edits, resolves, reopens
// and deletes, each fast-forwarding it, and reads the result back from another clone. It proves real
// GitHub refuses a move that isn't a fast forward, that the default branch never moves, that no PR
// opens, and that the format spec's two commands take a deleted comment's text off the branch and a
// server that had read it lets go of it. A comment on words of the page too: a selection made on another
// version is refused, a fresh clone finds the words, and a clone whose page has them no more is sent none
// of them, and the commit that has the page as it was. And naming someone: who's named finds it in what's for
// them, from a fresh clone, and its author doesn't. It starts by deleting `docsworth/comments`, so each run
// creates it again.
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { COMMENTS_BRANCH, commentsPath } from "../../src/core/comments.js";
import { searched, wordsAt } from "../../src/core/comment-words.js";
import { loadConfig } from "../../src/core/config.js";
import { GitHubClient, GitHubError } from "../../src/core/github.js";
import { IdentityProvider, resolveToken } from "../../src/core/identity.js";
import { KnowledgeService, ToolError } from "../../src/core/service.js";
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
const PAGE = "rb-scale-cluster";

const info = await gh.getRepo(repo);
const mainBefore = await gh.getBranchSha(repo, info.default_branch).catch(() => null);
if (!mainBefore) {
  console.log(`SKIPPED: ${repo} has no ${info.default_branch} branch yet; run \`npm run live:github\` first, which seeds it`);
  process.exit(0);
}
const openPrs = async () => (await gh.request<{ number: number }[]>("GET", `/repos/${repo}/pulls?state=open&per_page=100`)).data.map((p) => p.number).sort((a, b) => a - b);
const parentsOf = async (sha: string) => (await gh.request<{ parents: { sha: string }[] }>("GET", `/repos/${repo}/git/commits/${sha}`)).data.parents.map((p) => p.sha);
const prsBefore = await openPrs();

// Each run creates the branch again, from nothing.
await gh.deleteBranch(repo, COMMENTS_BRANCH).catch((e: unknown) => (e instanceof GitHubError && (e.status === 404 || e.status === 422) ? undefined : Promise.reject(e)));

const work = mkdtempSync(join(tmpdir(), "docsworth-live-comments-"));
// A store's fetch doesn't hold a process open; this script waits for some.
const hold = setInterval(() => {}, 1000);
const git = (dir: string, ...args: string[]) => execFileSync("git", [...GH_CREDS, "-C", dir, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const cloned = (name: string) => {
  execFileSync("git", [...GH_CREDS, "clone", "-q", `https://github.com/${repo}.git`, join(work, name)], { stdio: "pipe" });
  return join(work, name);
};
/** A person's session on a clone, as `serve` builds one. */
const session = (dir: string) => new KnowledgeService(dir, new IdentityProvider(loadConfig(dir), gh), () => new Date());

try {
  const dir = cloned("a");
  const s = session(dir);
  const said = `The soak was 45 minutes today (live check ${Date.now()}).`;

  const first = await s.uiComment({ id: PAGE, action: "add", text: said });
  const commit = (r: object) => (r as { commit: string }).commit;
  check("a comment creates the branch at a root commit", (await parentsOf(commit(first))).length === 0, commit(first).slice(0, 7));
  const thread = async (on = s) => (await on.uiComments({ id: PAGE })).threads.find((t) => t.id === first.comment);
  check("…and its author is shown it at once, before any fetch", (await thread())?.text === said && (await thread())?.mine === true);

  const reply = await s.uiComment({ id: PAGE, action: "add", reply_to: first.comment, text: "Set by the canary step." });
  check("a reply fast-forwards it", JSON.stringify(await parentsOf(commit(reply))) === JSON.stringify([commit(first)]));
  const seen = async () => (await thread())!.seen;
  const stale = await seen();
  const edit = await s.uiComment({ id: PAGE, action: "edit", comment: reply.comment, seen: stale, text: "Set by the canary step, in the config." });
  const refused = await s.uiComment({ id: PAGE, action: "resolve", comment: first.comment, seen: stale }).then(
    () => null,
    (e: unknown) => (e instanceof ToolError ? e : Promise.reject(e)),
  );
  check("a change to a thread that has changed since is refused", refused?.message.startsWith("this thread has changed since you saw it") === true, refused?.message ?? "written");
  await s.uiComment({ id: PAGE, action: "resolve", comment: first.comment, seen: await seen() });
  check("resolved", (await thread())?.open === false, (await thread())?.resolved?.by);
  await s.uiComment({ id: PAGE, action: "reopen", comment: first.comment, seen: await seen() });
  check("reopened", (await thread())?.open === true);

  // A commit on the first one (stale now) can't move the branch: GitHub's own refusal.
  const { tree } = await gh.getCommit(repo, commit(first));
  const old = await gh.createCommit(repo, "stale (live check)", tree.sha, commit(first));
  const moved = await gh.updateRef(repo, COMMENTS_BRANCH, old).then(
    () => "moved",
    (e: unknown) => (e instanceof GitHubError ? `HTTP ${e.status}` : String(e)),
  );
  check("GitHub refuses a move that isn't a fast forward (what makes a lost race retry)", moved === "HTTP 422", moved);

  const other = session(cloned("b"));
  const read = await thread(other);
  check("a fresh clone reads the thread", read?.text === said && read.replies[0]?.text === "Set by the canary step, in the config." && read.replies[0].edited !== undefined);

  // On words of the page, as the web app sends them: with what's either side, from the version shown.
  const EXACT = "Pending pods for more than 10 minutes";
  const page = (await s.uiPage({ id: PAGE })) as { content: string; version: string };
  const at = page.content.indexOf(EXACT);
  const chosen = { version: page.version, ...wordsAt(searched(page.content).text, at, at + EXACT.length) };
  const older = await s.uiComment({ id: PAGE, action: "add", text: "Which pods?", on: { ...chosen, version: "0".repeat(40) } }).then(
    () => null,
    (e: unknown) => (e instanceof ToolError ? e : Promise.reject(e)),
  );
  check("words chosen on another version of the page are refused", older?.message.startsWith("the page has changed since you chose those words") === true, older?.message ?? "written");
  const onWords = await s.uiComment({ id: PAGE, action: "add", text: "Which pods?", on: chosen });
  const kept = await gh.getFile(repo, commentsPath(PAGE), COMMENTS_BRANCH).then((f) => (JSON.parse(Buffer.from(f.content, "base64").toString("utf8")) as { comments: { id: string; on?: { version: string; exact: string } }[] }).comments.find((c) => c.id === onWords.comment)?.on);
  check("a comment on words keeps them on the branch, with the page's version", kept?.exact === EXACT && kept.version === page.version, JSON.stringify(kept));
  const c = cloned("c");
  const onOf = async (on: KnowledgeService) => (await on.uiComments({ id: PAGE })).threads.find((t) => t.id === onWords.comment)?.on;
  const found = await onOf(session(c));
  check("…a fresh clone finds them in its page", found !== undefined && "words" in found && found.words === EXACT, JSON.stringify(found));
  const file = join(c, git(c, "grep", "-l", `^id: ${PAGE}$`));
  writeFileSync(file, readFileSync(file, "utf8").replace(EXACT, "Pods left waiting"));
  const lost = await onOf(session(c));
  check("…and one whose page has them no more is sent none, but the page as it was", lost !== undefined && "gone" in lost && !JSON.stringify(lost).includes("Pending") && git(c, "cat-file", "-t", lost.at ?? "none") === "commit", JSON.stringify(lost));
  await s.uiComment({ id: PAGE, action: "delete", comment: onWords.comment, seen: (await s.uiComments({ id: PAGE })).threads.find((t) => t.id === onWords.comment)!.seen });

  // Naming someone: a login GitHub gives no one (it has an underscore), read as if they had the clone.
  const NAMED = "docsworth_live_check";
  const naming = await s.uiComment({ id: PAGE, action: "add", text: `Is this still right, @${NAMED.toUpperCase()}?` });
  const them = { mode: "github" as const, login: NAMED, userId: 1, teams: new Set<string>(), repoAccess: true, canWrite: false };
  const theirs = await new KnowledgeService(cloned("d"), { get: async () => them, fresh: async () => them, github: null }, () => new Date()).uiForYou();
  check("a comment that names someone is for them, from a fresh clone", JSON.stringify(theirs.pages.map((p) => [p.id, p.items.map((i) => [i.id, i.why])])) === JSON.stringify([[PAGE, [[naming.comment, "named"]]]]), JSON.stringify(theirs));
  const own = await s.uiForYou({ all: true });
  check("…and never for the one who wrote it", !JSON.stringify(own).includes(naming.comment));
  await s.uiComment({ id: PAGE, action: "delete", comment: naming.comment, seen: (await s.uiComments({ id: PAGE })).threads.find((t) => t.id === naming.comment)!.seen });

  await s.uiComment({ id: PAGE, action: "delete", comment: reply.comment, seen: await seen() });
  const gone = await s.uiComment({ id: PAGE, action: "delete", comment: first.comment, seen: await seen() });
  const onBranch = await gh.getFile(repo, commentsPath(PAGE), COMMENTS_BRANCH).then((f) => Buffer.from(f.content, "base64").toString("utf8"));
  check("deleted, the text is in the branch's file no more", !onBranch.includes(said) && !onBranch.includes("canary step"));
  check("…and still in its history", git(dir, "fetch", "origin", COMMENTS_BRANCH) === "" && git(dir, "log", "-p", "FETCH_HEAD").includes(said));

  // The format spec's two commands ("Taking a comment's text out of git history").
  git(dir, "fetch", "origin", COMMENTS_BRANCH);
  const bare = git(dir, "-c", "user.name=docsworth", "-c", "user.email=docsworth@example.com", "commit-tree", "FETCH_HEAD^{tree}", "-m", "Comments, without their history");
  git(dir, "push", "-q", "origin", `--force-with-lease=${COMMENTS_BRANCH}:${git(dir, "rev-parse", "FETCH_HEAD")}`, `${bare}:refs/heads/${COMMENTS_BRANCH}`);
  check("the branch is one commit again, of what's there now", (await gh.getBranchSha(repo, COMMENTS_BRANCH)) === bare && (await parentsOf(bare)).length === 0, `${commit(gone).slice(0, 7)} → ${bare.slice(0, 7)}`);
  // The other clone's server read the thread before it was deleted; its next fetch is what lets go of it.
  const until = Date.now() + 75_000;
  let left = await thread(other);
  while (left && Date.now() < until) {
    await new Promise((r) => setTimeout(r, 2000));
    left = await thread(other);
  }
  check("a server that had read the text lets go of it at its next fetch", left === undefined && git(join(work, "b"), "log", "-p", `refs/remotes/origin/${COMMENTS_BRANCH}`).includes(said) === false);

  check(`${info.default_branch} never moved`, (await gh.getBranchSha(repo, info.default_branch)) === mainBefore);
  check("no PR opened", JSON.stringify(await openPrs()) === JSON.stringify(prsBefore));
} finally {
  clearInterval(hold);
  rmSync(work, { recursive: true, force: true });
}
done();
