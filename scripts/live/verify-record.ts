// Live check for verification records: the real GitHub scratch repo that `live:github` seeds.
// It writes records through the real Git Data API as `verify` does (the records branch created
// at a root commit, then fast-forwarded), proves real GitHub refuses a move that isn't a fast
// forward, that the default branch never moves, and that a clone reads what was written: a
// `loadRepo` of a fresh clone counts the owning team's record and ignores one naming another
// team. It starts by deleting the records branch, so each run creates it again. The scratch
// account is on no team, so the service's owner check is the fake's to prove (verify-record.test);
// this drives `recordVerification` directly, as live:write-path drives `updatePr`.
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../../src/core/config.js";
import { formatDate, utcToday } from "../../src/core/duration.js";
import { pageStatus } from "../../src/core/gate.js";
import { GitHubClient, GitHubError } from "../../src/core/github.js";
import { resolveToken } from "../../src/core/identity.js";
import { loadRepo } from "../../src/core/repo.js";
import { fetchRecords, RECORDS_BRANCH, recordPath, serializeRecord, type VerificationRecord } from "../../src/core/verifications.js";
import { recordsAreDefault, recordVerification } from "../../src/core/writes.js";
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

const info = await gh.getRepo(repo);
const mainBefore = await gh.getBranchSha(repo, info.default_branch).catch(() => null);
if (!mainBefore) {
  console.log(`SKIPPED: ${repo} has no ${info.default_branch} branch yet; run \`npm run live:github\` first, which seeds it`);
  process.exit(0);
}
const me = (await gh.getUser()).login;
const today = formatDate(utcToday(new Date()));
const defaults = [info.default_branch];
const record = (id: string, path: string, team: string): VerificationRecord => ({ format: 1, id, path, verified: today, by: me, team, commit: mainBefore });
const write = (r: VerificationRecord) => recordVerification(gh, { repo, defaults, id: r.id, content: serializeRecord(r), message: `verify(${r.id}): ${today} by @${me} (live check)` });
const parentsOf = async (sha: string) => (await gh.request<{ parents: { sha: string }[] }>("GET", `/repos/${repo}/git/commits/${sha}`)).data.parents.map((p) => p.sha);

// Each run creates the branch again, from nothing.
await gh.deleteBranch(repo, RECORDS_BRANCH).catch((e: unknown) => (e instanceof GitHubError && (e.status === 404 || e.status === 422) ? undefined : Promise.reject(e)));

const refused = await recordVerification(gh, { repo, defaults: [RECORDS_BRANCH], id: "rb-scale-cluster", content: "{}\n", message: "m" }).then(
  () => null,
  (e: Error) => e.message,
);
check("refused where the records branch is the default branch, before any request", refused === recordsAreDefault, refused ?? "written");
check("…and the branch wasn't created", await gh.getBranchSha(repo, RECORDS_BRANCH).then(() => false, () => true));

const scale = record("rb-scale-cluster", "knowledge/runbooks/scale-k8s-cluster.md", "platform");
const first = await write(scale);
check("the first record creates the branch at a root commit", (await parentsOf(first.commit)).length === 0, first.commit.slice(0, 7));
const second = await write(record("rb-rollback-deploy", "knowledge/runbooks/rollback-deploy.md", "platform"));
check("the next one fast-forwards it", JSON.stringify(await parentsOf(second.commit)) === JSON.stringify([first.commit]), second.commit.slice(0, 7));
const onBranch = await gh.getFile(repo, recordPath("rb-scale-cluster"), RECORDS_BRANCH).then((f) => Buffer.from(f.content, "base64").toString("utf8"));
check("the record is on the branch as written", onBranch === serializeRecord(scale));

// As verify writes: the content made from the page's record at the branch's head, read at that commit.
let seen: string | null | undefined;
const again = await recordVerification(gh, {
  repo,
  defaults,
  id: "rb-scale-cluster",
  content: (existing) => {
    seen = existing === null ? null : existing.toString("utf8");
    return serializeRecord({ ...scale, by: me });
  },
  message: `verify(rb-scale-cluster): ${today} by @${me} (live check, again)`,
});
check("a write is handed the page's record at the branch's head", seen === serializeRecord(scale), seen === undefined ? "never called" : String(seen?.length));
check("…and fast-forwards on it", JSON.stringify(await parentsOf(again.commit)) === JSON.stringify([second.commit]));

// A commit on the first record (stale now) can't move the branch: GitHub's own refusal.
const { tree } = await gh.getCommit(repo, first.commit);
const stale = await gh.createCommit(repo, "stale (live check)", tree.sha, first.commit);
const moved = await gh.updateRef(repo, RECORDS_BRANCH, stale).then(
  () => "moved",
  (e: unknown) => (e instanceof GitHubError ? `HTTP ${e.status}` : String(e)),
);
check("GitHub refuses a move that isn't a fast forward (what makes a lost race retry)", moved === "HTTP 422", moved);

// A record naming another team than the page's owner: what anyone with push access could write.
const forged = await write(record("rb-deploy-prod", "knowledge/runbooks/deploy-production.md", "security"));
check(`${info.default_branch} never moved`, (await gh.getBranchSha(repo, info.default_branch)) === mainBefore);

// A fresh clone reads them: git clone fetches every branch.
const work = mkdtempSync(join(tmpdir(), "docsworth-live-records-"));
try {
  execFileSync("git", [...GH_CREDS, "clone", "-q", `https://github.com/${repo}.git`, work], { stdio: "pipe" });
  const tip = execFileSync("git", ["-C", work, "rev-parse", `refs/remotes/origin/${RECORDS_BRANCH}`], { encoding: "utf8" }).trim();
  check("the clone has the records ref at the branch's head", tip === forged.commit, tip.slice(0, 7));
  const now = new Date();
  const loaded = loadRepo(work, loadConfig(work), { now });
  const page = loaded.byId.get("rb-scale-cluster");
  check("loadRepo counts the owning team's record", page?.last_verified === today && page.verification?.by === me, `${page?.last_verified} by ${page?.verification?.by}`);
  check("…and the gate does: the page is citable", page ? pageStatus(page, loaded, now).citable : false);
  const deploy = loaded.byId.get("rb-deploy-prod");
  check("a record naming another team counts for nothing", deploy !== undefined && deploy.verification === undefined, deploy?.last_verified);
  check("the load names the commit it read", loaded.records?.commit === forged.commit);

  // The background fetch verify starts: with the user's own git credentials.
  const later = await write(record("rb-restore-postgres", "knowledge/runbooks/restore-postgres.md", "data"));
  // fetchRecords doesn't hold a process open (a server that's done exits): this one waits for it.
  const hold = setInterval(() => {}, 1000);
  const fetched = await fetchRecords(work, "origin").finally(() => clearInterval(hold));
  const after = execFileSync("git", ["-C", work, "rev-parse", `refs/remotes/origin/${RECORDS_BRANCH}`], { encoding: "utf8" }).trim();
  check("fetchRecords brings the branch's new head into the clone", fetched && after === later.commit, fetched ? after.slice(0, 7) : "the fetch failed (your git credentials for github.com)");
} finally {
  rmSync(work, { recursive: true, force: true });
}
done();
