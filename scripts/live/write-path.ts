// Live check for the write path's moves, attachments and PR updates: the real `docsworth serve`,
// over HTTP as the web app calls it, against the real GitHub scratch repo that `live:github`
// seeds. It moves a page (with an attachment and the pages that link to it), adds to its own PR,
// moves a folder, reads each PR back with check_pr, serves an attachment from the checkout, and proves on real
// GitHub that an update built on a stale head is refused. Then draft_page: `verified` from the
// scratch account, which is on no team (refused), and a second page added to its own draft PR. Then it closes every PR it opened and
// deletes their branches: scratch PRs are never merged. main is never written.
import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { deflateSync, crc32 } from "node:zlib";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { GitHubClient, GitHubError } from "../../src/core/github.js";
import { resolveToken } from "../../src/core/identity.js";
import { commitFiles, prMoved, PrUpdateError, updatePr } from "../../src/core/writes.js";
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

/** A small real PNG: a 1x1 image, padded by one ancillary chunk to `pad` bytes. */
function png(pad = 0): Buffer {
  const u32 = (n: number) => Buffer.from([(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255]);
  const chunk = (type: string, data: Buffer) => {
    const td = Buffer.concat([Buffer.from(type, "latin1"), data]);
    return Buffer.concat([u32(data.length), td, u32(crc32(td))]);
  };
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", Buffer.from([0, 0, 0, 1, 0, 0, 0, 1, 8, 6, 0, 0, 0])),
    ...(pad ? [chunk("zpAd", Buffer.alloc(pad, 7))] : []),
    chunk("IDAT", deflateSync(Buffer.from([0, 0, 128, 255, 255]))),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

const DEPLOY = "knowledge/runbooks/deploy-production.md";
const MOVED = "knowledge/runbooks/deploy/production.md";
const work = mkdtempSync(join(tmpdir(), "docsworth-live-write-"));
const state = mkdtempSync(join(tmpdir(), "docsworth-live-state-"));
let child: ChildProcess | undefined;
const opened: { number: number; branch: string }[] = [];
const fileAt = async (path: string, ref: string) => gh.getFile(repo, path, ref).then((f) => Buffer.from(f.content, "base64"), (e: GitHubError) => (e.status === 404 ? null : Promise.reject(e)));
const commitsOf = async (n: number) => (await gh.request<unknown[]>("GET", `/repos/${repo}/pulls/${n}/commits`)).data.length;
try {
  execFileSync("git", [...GH_CREDS, "clone", "-q", `https://github.com/${repo}.git`, work], { stdio: "pipe" });
  // An image in the checkout only, linked from a page there: what ui_attachment serves. Never pushed.
  const local = join(work, "knowledge/runbooks/rollback-deploy.assets/local.png");
  mkdirSync(join(work, "knowledge/runbooks/rollback-deploy.assets"), { recursive: true });
  writeFileSync(local, png());
  const rollback = join(work, "knowledge/runbooks/rollback-deploy.md");
  writeFileSync(rollback, `${readFileSync(rollback, "utf8")}\n![Local](rollback-deploy.assets/local.png)\n`);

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
  check("serve starts in GitHub mode", url.hostname === "127.0.0.1");
  const client = new Client({ name: "docsworth-live-write-path", version: "0" });
  await client.connect(new StreamableHTTPClientTransport(new URL("/mcp", url), { requestInit: { headers: { authorization: `Bearer ${url.hash.slice(3)}` } } }));
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const r = await client.callTool({ name, arguments: args });
    return { isError: Boolean(r.isError), data: r.structuredContent as Record<string, any> };
  };

  // ui_attachment: the checkout's image, through the page that shows it.
  const att = await call("ui_attachment", { id: "rb-rollback-deploy", src: "rollback-deploy.assets/local.png" });
  check("ui_attachment serves an image a page shows, as its bytes", !att.isError && att.data.mime === "image/png" && Buffer.from(att.data.data, "base64").equals(png()), att.isError ? JSON.stringify(att.data) : "");
  const hidden = await call("ui_attachment", { id: "rb-rollback-deploy", src: "rollback-deploy.assets/missing.png" });
  check("ui_attachment refuses what the page doesn't show, as not found", hidden.isError && hidden.data.error?.code === "not_found");

  // A move with an upload and an edit, in one PR and one commit.
  const shot = png(300_000);
  const move = await call("propose_edit", {
    id: "rb-deploy-prod",
    move_to: "runbooks/deploy/production.md",
    edits: [{ old: "Never `kubectl apply` by hand.", new: "Never `kubectl apply` by hand.\n\n![The pipeline](deploy-production.assets/pipeline.png)" }],
    attachments: [{ name: "pipeline.png", data: shot.toString("base64") }],
    reason: "live:write-path: a move with an upload",
  });
  check("propose_edit move_to opens a PR", !move.isError && typeof move.data.pr_number === "number", move.isError ? JSON.stringify(move.data) : `#${move.data.pr_number}`);
  if (!move.isError) {
    opened.push({ number: move.data.pr_number, branch: move.data.branch });
    const head = move.data.branch;
    check("the page is gone from its old path on the branch", (await fileAt(DEPLOY, head)) === null);
    const moved = (await fileAt(MOVED, head))?.toString("utf8") ?? "";
    check("the page is at its new path, its upload's link rewritten", moved.includes("![The pipeline](production.assets/pipeline.png)") && moved.includes("id: rb-deploy-prod"));
    check("its own links follow it", moved.includes("](../../decisions/ADR-0002-argo-rollouts.md)"));
    check("the upload is committed beside it, byte for byte", (await fileAt("knowledge/runbooks/deploy/production.assets/pipeline.png", head))?.equals(shot) === true);
    const index = (await fileAt("knowledge/index.md", head))?.toString("utf8") ?? "";
    check("a page that links to it is rewritten", index.includes("](runbooks/deploy/production.md)"), `links_updated ${JSON.stringify(move.data.links_updated)}`);
    check("one commit", (await commitsOf(move.data.pr_number)) === 1);
    const listed = (await gh.request<{ status: string; filename: string }[]>("GET", `/repos/${repo}/pulls/${move.data.pr_number}/files`)).data;
    console.log(`        GitHub lists the moved page as: ${listed.filter((f) => f.filename.endsWith("production.md")).map((f) => f.status).join(", ")}`);
    const c = await call("check_pr", { pr_number: move.data.pr_number });
    check("check_pr reads the move", !c.isError && c.data.pages.some((p: any) => p.id === "rb-deploy-prod" && p.change === "moved"), c.isError ? JSON.stringify(c.data) : "");
  }
  // A whole folder: previewed, then moved in one PR, its texts sent in the tree request.
  const folder = { from: "onboarding", to: "people/onboarding" };
  const shown = await call("ui_move_folder", folder);
  check("ui_move_folder previews a folder's move", !shown.isError && shown.data.preview === true && shown.data.ready === true && shown.data.pages.length === 2, JSON.stringify(shown.isError ? shown.data : { pages: shown.data.pages.length, linking: shown.data.linking.length, problems: shown.data.problems, owners: shown.data.owners }));
  if (!shown.isError && shown.data.ready) {
    const sent = await call("ui_move_folder", { ...folder, reason: "live:write-path: a folder", seen: shown.data.seen });
    check("and moves it in one PR", !sent.isError && typeof sent.data.pr_number === "number", sent.isError ? JSON.stringify(sent.data) : `#${sent.data.pr_number}, ${JSON.stringify(sent.data.moved)}`);
    if (!sent.isError && sent.data.pr_number) {
      opened.push({ number: sent.data.pr_number, branch: sent.data.branch });
      const [was, now] = await Promise.all([fileAt("knowledge/onboarding/on-call.md", "main"), fileAt("knowledge/people/onboarding/on-call.md", sent.data.branch)]);
      check("each page is at its new path, gone from the old one", now !== null && was !== null && now.toString("utf8").includes("id: onb-on-call") && (await fileAt("knowledge/onboarding/on-call.md", sent.data.branch)) === null);
      const home = (await fileAt("knowledge/index.md", sent.data.branch))?.toString("utf8") ?? "";
      check("the links to them follow", home.includes("](people/onboarding/on-call.md)") && !home.includes("](onboarding/"));
      check("one commit", (await commitsOf(sent.data.pr_number)) === 1);
      const c = await call("check_pr", { pr_number: sent.data.pr_number });
      check("check_pr reads the folder's move", !c.isError && c.data.kind === "move" && c.data.pages.filter((p: any) => p.change === "moved").length === 2, c.isError ? JSON.stringify(c.data) : JSON.stringify(c.data.pages.map((p: any) => [p.id, p.change])));
    }
  }

  // A move with the page rewritten: GitHub no longer sees a rename, and lists the old file removed
  // and the new one added. check_pr reads it from the removed blob's id and the added page's.
  const rewrite = await call("propose_edit", {
    id: "rb-rollback-deploy",
    move_to: "runbooks/rollback/rollback-deploy.md",
    body: `# Roll back a deploy\n\n${"Rewritten entirely by live:write-path, so GitHub sees no rename. ".repeat(60)}\n`,
    reason: "live:write-path: a move with a big edit",
  });
  check("a move with a big edit opens a PR", !rewrite.isError, rewrite.isError ? JSON.stringify(rewrite.data) : `#${rewrite.data.pr_number}`);
  if (!rewrite.isError) {
    opened.push({ number: rewrite.data.pr_number, branch: rewrite.data.branch });
    const n = rewrite.data.pr_number;
    // GitHub lists a PR's files a moment after it opens: wait until they're there.
    let listed: { status: string; filename: string; sha: string }[] = [];
    for (let i = 0; i < 20; i++) {
      listed = (await gh.request<typeof listed>("GET", `/repos/${repo}/pulls/${n}/files`)).data;
      if (listed.some((f) => f.filename.endsWith("rollback/rollback-deploy.md"))) break;
      await new Promise((r) => setTimeout(r, 750));
    }
    const shape = listed.filter((f) => f.filename.endsWith("rollback-deploy.md")).map((f) => `${f.status} ${f.filename}`);
    console.log(`        GitHub lists it as: ${shape.join("; ")}`);
    const removed = listed.find((f) => f.status === "removed" && f.filename === "knowledge/runbooks/rollback-deploy.md");
    if (removed) {
      const oldBlob = (await gh.request<{ sha: string }>("GET", `/repos/${repo}/contents/knowledge/runbooks/rollback-deploy.md?ref=main`)).data.sha;
      check("a removed file's sha is its old blob, as check_pr reads it", removed.sha === oldBlob, `${removed.sha.slice(0, 7)} vs ${oldBlob.slice(0, 7)}`);
    }
    const c = await call("check_pr", { pr_number: n });
    check("check_pr reads the move with a big edit", !c.isError && c.data.pages.some((p: any) => p.id === "rb-rollback-deploy" && p.change === "moved"), c.isError ? JSON.stringify(c.data) : "");
  }
  check("main is unchanged", (await gh.getBranchSha(repo, "main")) === mainSha);

  // Your own PR: open one, add to it, read its version back.
  const first = await call("propose_edit", { id: "rb-hotfix", append: "## Notes\n\nlive:write-path: first.", reason: "live:write-path: a PR to add to" });
  check("propose_edit opens a PR to add to", !first.isError, first.isError ? JSON.stringify(first.data) : `#${first.data.pr_number}`);
  if (!first.isError) {
    opened.push({ number: first.data.pr_number, branch: first.data.branch });
    const n = first.data.pr_number;
    const more = await call("propose_edit", {
      id: "rb-hotfix",
      pr_number: n,
      edits: [{ old: "live:write-path: first.", new: "live:write-path: first, then more. ![A shot](hotfix-branch.assets/shot.png)" }],
      attachments: [{ name: "shot.png", data: png().toString("base64") }],
      reason: "live:write-path: an update",
    });
    check("pr_number adds a commit to the same PR", !more.isError && more.data.updated === true && more.data.pr_number === n, more.isError ? JSON.stringify(more.data) : "");
    // GitHub lists a PR's commits a moment after its branch moves: wait for it, as ownPr does.
    let commits = 0;
    for (let i = 0; i < 20 && (commits = await commitsOf(n)) !== 2; i++) await new Promise((r) => setTimeout(r, 750));
    check("two commits now, and no second PR", commits === 2, `${commits}`);
    const view = await call("ui_pr_page", { id: "rb-hotfix", pr_number: n });
    check("ui_pr_page shows the PR's version", !view.isError && String(view.data.content).includes("first, then more."), view.isError ? JSON.stringify(view.data) : "");
    const c = await call("check_pr", { pr_number: n });
    check("check_pr reads the PR with its attachment", !c.isError && c.data.pages.some((p: any) => p.id === "rb-hotfix"), c.isError ? JSON.stringify(c.data) : "");

    // On real GitHub: an update built on a head that moved since is refused, and the head stays.
    const pr = await gh.getPull(repo, n);
    const head = pr.head.sha;
    const older = (await gh.request<{ parents: { sha: string }[] }>("GET", `/repos/${repo}/git/commits/${head}`)).data.parents[0]!.sha;
    const refused = await updatePr(gh, { repo, baseBranch: "main", prNumber: n, branch: pr.head.ref, head: older, pageId: "rb-hotfix", changes: [{ path: "knowledge/runbooks/hotfix-branch.md", bytes: Buffer.from("stale") }], commitMessage: "live: stale" }).then(
      () => "applied",
      (e: unknown) => (e instanceof PrUpdateError ? e.message : String(e)),
    );
    check("an update built on an older head is refused, as 'changed'", refused === prMoved(n), refused);
    const sideways = await commitFiles(gh, repo, mainSha, [{ path: "knowledge/runbooks/hotfix-branch.md", bytes: Buffer.from("sideways") }], "live: not a descendant");
    const nonFf = await gh.updateRef(repo, pr.head.ref, sideways).then(() => "applied", (e: GitHubError) => `${e.status}`);
    check("GitHub refuses a commit that doesn't descend from the head (422)", nonFf === "422", nonFf);
    check("the PR's head is where it was", (await gh.getBranchSha(repo, pr.head.ref)) === head);
  }

  // draft_page (finding 28). `verified` is the owning team's: the scratch account is on none, so the
  // real teams API refuses it, before anything is created; the fake proves the rest of it.
  const page = (title: string) => ({ type: "runbook", title, owner_team: "platform", body: `# ${title}\n\nlive:write-path.\n`, reason: "live:write-path: a draft PR to add to" });
  const vouched = await call("draft_page", { ...page("Live verified draft"), verified: true });
  if (vouched.isError) check("draft_page `verified` is refused off the owning team", vouched.data.error?.code === "forbidden" && /^only members of @[^/]+\/platform can verify a page for it/.test(vouched.data.error?.message ?? ""), JSON.stringify(vouched.data));
  else {
    opened.push({ number: vouched.data.pr_number, branch: vouched.data.branch });
    console.log("        the account is on platform: the verified draft opened");
    check("its page is canonical on the branch", ((await fileAt(vouched.data.path, vouched.data.branch))?.toString("utf8") ?? "").includes("\nstatus: canonical\n"));
  }
  const draft = await call("draft_page", page("Live draft one"));
  check("draft_page opens a draft PR to add to", !draft.isError, draft.isError ? JSON.stringify(draft.data) : `#${draft.data.pr_number}`);
  if (!draft.isError) {
    opened.push({ number: draft.data.pr_number, branch: draft.data.branch });
    const n = draft.data.pr_number;
    // At once, as an agent would: no wait for GitHub to list the PR's files.
    const added = await call("draft_page", { ...page("Live draft two"), pr_number: n });
    check("pr_number adds the page to the same draft PR", !added.isError && added.data.updated === true && added.data.pr_number === n && added.data.branch === draft.data.branch, added.isError ? JSON.stringify(added.data) : "");
    if (!added.isError) {
      let commits = 0;
      for (let i = 0; i < 20 && (commits = await commitsOf(n)) !== 2; i++) await new Promise((r) => setTimeout(r, 750));
      check("two commits on one draft PR", commits === 2, `${commits}`);
      for (const d of [draft.data, added.data]) check(`${d.path} is a draft on the branch`, ((await fileAt(d.path, draft.data.branch))?.toString("utf8") ?? "").includes("\nstatus: draft\n"));
      let c = await call("check_pr", { pr_number: n });
      for (let i = 0; i < 20 && !c.isError && c.data.pages.length !== 2; i++) {
        await new Promise((r) => setTimeout(r, 750));
        c = await call("check_pr", { pr_number: n });
      }
      check("check_pr reads both pages as added", !c.isError && c.data.kind === "draft" && c.data.pages.filter((p: any) => p.change === "added").length === 2, c.isError ? JSON.stringify(c.data) : JSON.stringify(c.data.pages.map((p: any) => p.id)));
      // A draft PR's head, on real GitHub: an add built on an older head is refused.
      const pr = await gh.getPull(repo, n);
      const older = (await gh.request<{ parents: { sha: string }[] }>("GET", `/repos/${repo}/git/commits/${pr.head.sha}`)).data.parents[0]!.sha;
      const stale = await updatePr(gh, { repo, baseBranch: "main", prNumber: n, branch: pr.head.ref, head: older, pageId: added.data.id, kind: "draft", changes: [{ path: "knowledge/runbooks/live-stale.md", bytes: Buffer.from("stale") }], commitMessage: "live: stale" }).then(
        () => "applied",
        (e: unknown) => (e instanceof PrUpdateError ? e.message : String(e)),
      );
      check("an add built on an older draft head is refused, as 'changed'", stale === prMoved(n), stale);
      check("the draft PR's head is where it was", (await gh.getBranchSha(repo, pr.head.ref)) === pr.head.sha);
    }
  }
  check("main is still unchanged", (await gh.getBranchSha(repo, "main")) === mainSha);
  await client.close();
} finally {
  child?.kill();
  let cleaned = true;
  for (const pr of opened) {
    await gh.request("PATCH", `/repos/${repo}/pulls/${pr.number}`, { state: "closed" }).catch((e: Error) => console.log(`could not close #${pr.number}: ${e.message}`));
    await gh.deleteBranch(repo, pr.branch).catch((e: Error) => console.log(`could not delete ${pr.branch}: ${e.message}`));
    const state = (await gh.getPull(repo, pr.number).catch(() => null))?.state;
    const branchGone = await gh.getBranchSha(repo, pr.branch).then(() => false, () => true);
    cleaned &&= state === "closed" && branchGone;
  }
  check("the PRs it opened are closed and their branches deleted", cleaned, opened.map((p) => `#${p.number}`).join(", "));
  rmSync(work, { recursive: true, force: true });
  rmSync(state, { recursive: true, force: true });
}
done();
