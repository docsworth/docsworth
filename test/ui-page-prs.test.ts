import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadConfig } from "../src/core/config.js";
import { GitHubClient } from "../src/core/github.js";
import { IdentityProvider, LOCAL_IDENTITY } from "../src/core/identity.js";
import { forgetPrFiles, KnowledgeService, type ToolError } from "../src/core/service.js";
import { FakeGitHub } from "./fake-github.js";
import { acmeOnGitHub, copyAcme, fixedIdentity, NOW, page, readAndVerify } from "./helpers.js";

// ui_page_prs: the open Docsworth PRs that change a page, for the web app's edit screen (and any
// other view of a page). A PR is Docsworth's by check_pr's own test (its branch's shape, this repo, the
// default branch, a few files), and changes the page when one of its own files is the page's,
// whatever its branch says. It names no PR title, branch or other file, and taints with the
// page alone.

const DEPLOY = "knowledge/runbooks/deploy-production.md";
const ROLLBACK = "knowledge/runbooks/rollback-deploy.md";
const ROTATE = "knowledge/security/rotate-db-credentials.md";
const BRANCH = (verb = "propose", id = "rb-deploy-prod") => `docsworth/${verb}/${id}-20261102T090000-abc123`;

let acme: ReturnType<typeof acmeOnGitHub>;
let gh: FakeGitHub;
beforeEach(() => {
  forgetPrFiles();
  acme = acmeOnGitHub();
  gh = new FakeGitHub(
    "acme/knowledge",
    "acme",
    {
      alice: { login: "alice", teams: ["platform"], push: true },
      sam: { login: "sam", teams: ["security"], push: true },
      noprs: { login: "noprs", teams: ["platform"], push: true, noPulls: true },
    },
    acme.root,
  );
});
afterEach(() => {
  acme.cleanup();
  expect(gh.violations).toEqual([]);
});

const service = (user: string) => new KnowledgeService(acme.root, new IdentityProvider(loadConfig(acme.root), new GitHubClient(user, { fetch: gh.fetch })), () => NOW);
const onDisk = (path: string) => readFileSync(join(acme.root, path), "utf8");
const rejection = (p: Promise<unknown>) => p.then(() => undefined, (e: unknown) => e as ToolError);
/** The PRs' numbers, from an answer that checked GitHub. */
async function numbers(user: string, id: string) {
  const r = await service(user).uiPagePrs({ id });
  if (!r.checked) throw new Error(r.why);
  return r.prs.map((p) => p.number);
}
const filesAsked = () => gh.requests.filter((r) => /\/pulls\/\d+\/files$/.test(r.path)).length;

describe("ui_page_prs: which PRs", () => {
  it("lists the PRs Docsworth opened on the page, and says exactly that much of each", async () => {
    // A draft's verify is a PR (a canonical page's is a record, which opens none).
    const draft = onDisk(DEPLOY).replace("status: canonical", "status: draft");
    writeFileSync(join(acme.root, DEPLOY), draft);
    gh.push("main", DEPLOY, draft);
    const edit = await service("alice").proposeEdit({ id: "rb-deploy-prod", append: "## Notes\n\nMore.", reason: "r" });
    const verified = await readAndVerify(service("alice"), "rb-deploy-prod");
    if (!("pr_number" in verified)) throw new Error("a draft's verify opens a PR");
    await service("alice").proposeEdit({ id: "rb-rollback-deploy", append: "## Notes\n\nElsewhere.", reason: "r" });
    const r = await service("alice").uiPagePrs({ id: "rb-deploy-prod" });
    expect(Object.keys(r).sort()).toEqual(["checked", "id", "prs", "truncated"]);
    expect(r).toEqual({
      id: "rb-deploy-prod",
      checked: true,
      truncated: false,
      prs: [
        // A verify PR says whether merging it now would make citable text nobody read (github-write.test.ts).
        { number: verified.pr_number, url: verified.pr_url, kind: "verify", author: "alice", opened: expect.stringMatching(/^2026-11-01T/), draft: false, yours: true, outdated: false },
        { number: edit.pr_number, url: edit.pr_url, kind: "propose", author: "alice", opened: expect.stringMatching(/^2026-11-01T/), draft: false, yours: true },
      ],
    });
    expect(await numbers("alice", "rb-rollback-deploy")).toHaveLength(1);
    expect(await numbers("alice", "rb-restore-postgres")).toEqual([]);
  });

  it("counts a PR by its own files: removed, or renamed from the page, counts; another page doesn't", async () => {
    const removed = gh.rawPull({ head: BRANCH(), files: [{ filename: DEPLOY, status: "removed", content: onDisk(DEPLOY) }] });
    const renamed = gh.rawPull({ head: BRANCH(), files: [{ filename: "knowledge/runbooks/deploy.md", previous_filename: DEPLOY, status: "renamed", content: onDisk(DEPLOY) }] });
    // Its branch names the page; its files don't.
    gh.rawPull({ head: BRANCH("propose", "rb-deploy-prod"), files: [{ filename: ROLLBACK, status: "modified", content: `${onDisk(ROLLBACK)}\nMore.\n` }] });
    expect((await numbers("alice", "rb-deploy-prod")).sort()).toEqual([removed, renamed].sort());
  });

  it("counts a PR that changes only the page's attachments, as one the editor can add to (Codex's final branch review)", async () => {
    const attached = gh.rawPull({ head: BRANCH(), files: [{ filename: "knowledge/runbooks/deploy-production.assets/flow.png", status: "added", content: "png" }] });
    const movedAway = gh.rawPull({ head: BRANCH(), files: [{ filename: "knowledge/runbooks/x.png", previous_filename: "knowledge/runbooks/deploy-production.assets/old.png", status: "renamed", content: "png" }] });
    // Another page's attachments, and a page (`.md`) under this page's attachments, don't count.
    gh.rawPull({ head: BRANCH(), files: [{ filename: "knowledge/runbooks/rollback-deploy.assets/flow.png", status: "added", content: "png" }] });
    gh.rawPull({ head: BRANCH(), files: [{ filename: "knowledge/runbooks/deploy-production.assets/notes.md", status: "added", content: onDisk(ROLLBACK) }] });
    expect((await numbers("alice", "rb-deploy-prod")).sort()).toEqual([attached, movedAway].sort());
  });

  it("counts no attachment that is another page's, or sits beside a page the viewer can't see (Codex's review of the final fixes)", async () => {
    // A hidden page inside the visible page's attachments, with its own beside it.
    mkdirSync(join(acme.root, "knowledge/runbooks/deploy-production.assets"), { recursive: true });
    writeFileSync(join(acme.root, "knowledge/runbooks/deploy-production.assets/private.md"), page({ id: "sec-private", owner_team: "security", acl: "security" }));
    const nested = gh.rawPull({ head: BRANCH(), files: [{ filename: "knowledge/runbooks/deploy-production.assets/private.assets/chart.png", status: "added", content: "png" }] });
    const beside = gh.rawPull({ head: BRANCH(), files: [{ filename: "knowledge/runbooks/deploy-production.assets/flow.png", status: "added", content: "png" }] });
    // alice can't see the nested page: neither PR is listed for the visible one.
    expect(await numbers("alice", "rb-deploy-prod")).toEqual([]);
    // sam can: the visible page gets its own attachment's PR, and the nested page gets its own.
    expect(await numbers("sam", "rb-deploy-prod")).toEqual([beside]);
    expect(await numbers("sam", "sec-private")).toEqual([nested]);
  });

  it("leaves out PRs that aren't Docsworth's: another branch, a fork, a deleted fork, another base, too many files", async () => {
    const page = [{ filename: DEPLOY, status: "modified", content: `${onDisk(DEPLOY)}\nMore.\n` }];
    gh.rawPull({ head: "feature/deploy-notes", files: page });
    gh.rawPull({ head: BRANCH(), headRepoId: 999, files: page });
    gh.rawPull({ head: BRANCH(), headRepoId: null, files: page });
    gh.rawPull({ head: BRANCH(), base: "release", files: page });
    const many = Array.from({ length: 20 }, (_, i) => ({ filename: `knowledge/runbooks/extra-${i}.md`, status: "added", content: `x${i}` }));
    gh.rawPull({ head: BRANCH(), files: [...many, ...page] });
    gh.rawPull({ head: BRANCH(), files: page, moreFiles: true });
    const ours = gh.rawPull({ head: BRANCH(), files: page });
    expect(await numbers("alice", "rb-deploy-prod")).toEqual([ours]);
  });

  it("says when there were more open PRs than it read", async () => {
    for (let i = 0; i < 101; i++) gh.rawPull({ head: `feature/${i}`, files: [{ filename: ROLLBACK, status: "modified", content: `${i}` }] });
    expect(await service("alice").uiPagePrs({ id: "rb-deploy-prod" })).toMatchObject({ checked: true, truncated: true });
  });

  it("reads each PR's files once per head commit and base tip", async () => {
    await service("alice").proposeEdit({ id: "rb-deploy-prod", append: "## Notes\n\nRead once.", reason: "r" });
    await numbers("alice", "rb-deploy-prod");
    const once = filesAsked();
    expect(once).toBe(1);
    await numbers("alice", "rb-rollback-deploy");
    expect(filesAsked()).toBe(once);
    // A push moves the head: its files are read again.
    const pr = gh.pulls[0]!;
    gh.push(pr.head, ROLLBACK, `${onDisk(ROLLBACK)}\nAlso this.\n`);
    expect(await numbers("alice", "rb-rollback-deploy")).toEqual([pr.number]);
    expect(filesAsked()).toBe(once + 1);
    // So does a move of its base: a PR's files are its head against where it meets the base,
    // which a merge into the base can move without touching the head.
    gh.push("main", "knowledge/runbooks/flush-cdn-cache.md", `${onDisk("knowledge/runbooks/flush-cdn-cache.md")}\nUpstream.\n`);
    await numbers("alice", "rb-rollback-deploy");
    expect(filesAsked()).toBe(once + 2);
  });
});

describe("ui_page_prs: what it reveals", () => {
  it("refuses a page the viewer can't see exactly as an unknown one, before asking GitHub anything", async () => {
    gh.rawPull({ head: BRANCH("propose", "rb-rotate-db-creds"), files: [{ filename: ROTATE, status: "modified", content: `${onDisk(ROTATE)}\nMore.\n` }] });
    const before = gh.requests.length;
    const hidden = await rejection(service("alice").uiPagePrs({ id: "rb-rotate-db-creds" }));
    const unknown = await rejection(service("alice").uiPagePrs({ id: "rb-no-such-page" }));
    expect(hidden).toMatchObject({ code: "not_found", message: "no page with id `rb-rotate-db-creds`" });
    expect(unknown).toMatchObject({ code: "not_found", message: "no page with id `rb-no-such-page`" });
    expect(gh.requests.slice(before).filter((r) => r.path.includes("/pulls"))).toEqual([]);
  });

  it("taints with the page alone: a PR that also touches a hidden page says nothing of it, and taints nothing more", async () => {
    // One PR changing an internal page and a security page.
    const both = gh.rawPull({
      head: BRANCH(),
      files: [
        { filename: DEPLOY, status: "modified", content: `${onDisk(DEPLOY)}\nMore.\n` },
        { filename: ROTATE, status: "modified", content: `${onDisk(ROTATE)}\nMore.\n` },
      ],
    });
    const sam = service("sam");
    const r = await sam.uiPagePrs({ id: "rb-deploy-prod" });
    expect(r.checked && r.prs.map((p) => p.number)).toEqual([both]);
    expect(JSON.stringify(r)).not.toMatch(/rotate|security|Raw|abc123/);
    // sam's tab saw nothing of security's: it can still draft an internal page.
    await expect(sam.draftPage({ type: "runbook", title: "Something internal", owner_team: "platform", body: "## Steps\n\n1. Do it.\n", reason: "r" })).resolves.toMatchObject({ pr_number: expect.any(Number) });
    // Asked about the security page itself, it taints with that page, as reading it does.
    const again = service("sam");
    await again.uiPagePrs({ id: "rb-rotate-db-creds" });
    await expect(again.draftPage({ type: "runbook", title: "Something internal", owner_team: "platform", body: "## Steps\n\n1. Do it.\n", reason: "r" })).rejects.toMatchObject({ code: "forbidden" });
  });

  it("says why it couldn't check, without GitHub or with a token that can't read pull requests; GitHub not answering is an error", async () => {
    const local = copyAcme();
    try {
      const svc = new KnowledgeService(local.root, fixedIdentity(LOCAL_IDENTITY), () => NOW);
      expect(await svc.uiPagePrs({ id: "rb-deploy-prod" })).toEqual({ id: "rb-deploy-prod", checked: false, why: "open pull requests need github.repo in .knowledge/config.yaml and a GitHub token" });
      // A hidden or unknown page is still not found there.
      expect(await rejection(svc.uiPagePrs({ id: "rb-rotate-db-creds" }))).toMatchObject({ code: "not_found" });
    } finally {
      local.cleanup();
    }
    expect(await service("noprs").uiPagePrs({ id: "rb-deploy-prod" })).toEqual({ id: "rb-deploy-prod", checked: false, why: "your token can't read pull requests in acme/knowledge: grant it Pull requests: read" });
    gh.listError = { status: 502, json: { message: "Bad Gateway" } };
    expect(await rejection(service("alice").uiPagePrs({ id: "rb-deploy-prod" }))).toMatchObject({ code: "unavailable", message: "GitHub didn't answer while listing open pull requests; try again" });
  });
});
