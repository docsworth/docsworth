// Live check for team mode's identity and writes: what GitHub tells a server's account about
// people, against the real scratch repo that `live:github` seeds. With the server's token
// (DOCSWORTH_TEAM_SERVER_TOKEN, a machine account with push and read:org), it proves read:org,
// reads every team the repo names, builds a writer's identity (and a reader's and an outsider's
// when named), and opens one PR for the writer as the server's account, checking the PR's
// author, the commit's co-author trailer and the ledger. It closes that PR and deletes its
// branch: scratch PRs are never merged. main is never written.
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../../src/core/config.js";
import { NoAccess } from "../../src/core/errors.js";
import { GitHubClient } from "../../src/core/github.js";
import { loadRepo } from "../../src/core/repo.js";
import { KnowledgeService } from "../../src/core/service.js";
import { namedTeams, PersonIdentity, TeamDirectory } from "../../src/core/team/identity.js";
import { PrLedger } from "../../src/core/team/ledger.js";
import { CommentLimit, teamWrites } from "../../src/core/team/writes.js";
import { check, done, loadEnv, missing, scratchRepo } from "./env.js";

loadEnv();
const lacking = missing("DOCSWORTH_TEAM_SERVER_TOKEN", "DOCSWORTH_TEAM_WRITER");
if (lacking.length) {
  console.log(`SKIPPED: ${lacking.join(", ")} (the server's machine-account token, and a login with write on the scratch repo)`);
  process.exit(0);
}
const repo = scratchRepo();
const gh = new GitHubClient(process.env.DOCSWORTH_TEAM_SERVER_TOKEN!);
const GH_CREDS = ["-c", "credential.helper=", "-c", "credential.helper=!gh auth git-credential"];

const work = mkdtempSync(join(tmpdir(), "docsworth-live-team-"));
const state = mkdtempSync(join(tmpdir(), "docsworth-live-team-state-"));
const opened: { number: number; branch: string }[] = [];
try {
  execFileSync("git", [...GH_CREDS, "clone", "-q", `https://github.com/${repo}.git`, work], { stdio: "pipe" });
  const config = loadConfig(work);
  const org = config.github.org;
  const server = (await gh.getUser()).login;
  const named = namedTeams(loadRepo(work));
  const ttlMs = config.policy.identity_cache_seconds * 1000;

  const teams = await gh.listOrgTeams(org).then(
    (t) => t.length,
    (e: Error) => e,
  );
  check(`the server's account (${server}) reads @${org}'s teams (read:org)`, typeof teams === "number", typeof teams === "number" ? `${teams} teams` : teams.message);

  const directory = new TeamDirectory(() => gh, org, ttlMs);
  await directory.teamsOf(0, named, true);
  const warnings = directory.warnings(named);
  check(`every team the repo names is listed (${[...named].sort().join(", ")})`, warnings.length === 0, warnings.join("; "));

  const identityOf = async (login: string) => {
    const user = await gh.getUserByLogin(login);
    const person = { userId: user.id, login: user.login };
    return { person, identity: new PersonIdentity({ person, gh: () => gh, repo: config.github.repo!, directory, named: () => named, ttlMs }) };
  };

  const writer = await identityOf(process.env.DOCSWORTH_TEAM_WRITER!);
  const w = await writer.identity.get();
  check(`@${w.login} can write ${repo}, with teams`, w.canWrite, [...w.teams].join(", ") || "none");

  if (process.env.DOCSWORTH_TEAM_READER) {
    const r = await (await identityOf(process.env.DOCSWORTH_TEAM_READER)).identity.get();
    check(`@${r.login} reads ${repo} and can't write it`, r.repoAccess && !r.canWrite);
  } else console.log("SKIPPED: a reader's identity (set DOCSWORTH_TEAM_READER to a login with read only)");

  if (process.env.DOCSWORTH_TEAM_OUTSIDER) {
    const outsider = await identityOf(process.env.DOCSWORTH_TEAM_OUTSIDER);
    const err = await outsider.identity.get().then(
      () => null,
      (e: unknown) => e,
    );
    check(`@${outsider.person.login} has no access, and is refused as such`, err instanceof NoAccess, err ? (err as Error).message : "an identity was built");
  } else console.log("SKIPPED: an outsider's refusal (set DOCSWORTH_TEAM_OUTSIDER to a login with no access)");

  // One PR, opened for the writer by the server's account.
  const ledger = new PrLedger(state);
  const writes = teamWrites({ person: { ...writer.person, tokenId: "live" }, ledger, gh: () => gh, serverLogin: server, serverCanWrite: true, comments: new CommentLimit() });
  const service = new KnowledgeService(work, writer.identity, () => new Date(), undefined, writes);
  const page = loadRepo(work).pages.find((p) => p.status === "canonical" && (p.acl === "internal" || w.teams.has(p.acl.toLowerCase())));
  if (!page) throw new Error(`no canonical page @${w.login} can see in ${repo}`);
  const r = await service.proposeEdit({ id: page.id, append: `Checked by live:team at ${new Date().toISOString()}.`, reason: "live:team: a PR opened for a person, closed after the check" });
  if (!("pr_number" in r) || typeof r.pr_number !== "number") throw new Error("propose_edit opened no PR");
  opened.push({ number: r.pr_number, branch: r.branch });
  const pr = await gh.getPull(repo, r.pr_number);
  check(`the PR's author is the server's account (${server})`, pr.user?.login === server, pr.user?.login ?? "none");
  const head = (await gh.getCommit(repo, pr.head.sha)) as { message?: string };
  const trailer = `Co-authored-by: ${w.login} <${writer.person.userId}+${w.login}@users.noreply.github.com>`;
  check(`its commit credits @${w.login} as co-author`, Boolean(head.message?.trimEnd().endsWith(trailer)), head.message?.split("\n").at(-1) ?? "no message");
  check(`the ledger names @${w.login} for #${r.pr_number}`, ledger.get(r.pr_number)?.userId === writer.person.userId);
  const prs = await service.uiPagePrs({ id: page.id });
  check(`ui_page_prs says #${r.pr_number} is @${w.login}'s`, prs.checked && prs.prs.some((p) => p.number === r.pr_number && p.yours));
} finally {
  for (const pr of opened) {
    await gh.request("PATCH", `/repos/${repo}/pulls/${pr.number}`, { state: "closed" }).catch((e: Error) => console.log(`could not close #${pr.number}: ${e.message}`));
    await gh.deleteBranch(repo, pr.branch).catch((e: Error) => console.log(`could not delete ${pr.branch}: ${e.message}`));
  }
  rmSync(work, { recursive: true, force: true });
  rmSync(state, { recursive: true, force: true });
}
done();
