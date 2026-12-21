import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadConfig } from "../src/core/config.js";
import { GitHubClient } from "../src/core/github.js";
import { IdentityProvider } from "../src/core/identity.js";
import { KnowledgeService } from "../src/core/service.js";
import { FakeGitHub } from "./fake-github.js";
import { acmeOnGitHub, NOW } from "./helpers.js";

// On GitHub, only verify makes a page canonical through Docsworth, as in a folder: propose_edit
// opened a PR that made platform's draft canonical for anyone with push (found 2026-12-19, as
// `sam` of security), around verify's owner check. Each way propose_edit can set the status is
// refused before anything is written.

const DEPLOY = "knowledge/runbooks/deploy-production.md";

let acme: ReturnType<typeof acmeOnGitHub>;
let gh: FakeGitHub;
beforeEach(() => {
  acme = acmeOnGitHub();
  gh = new FakeGitHub(
    "acme/knowledge",
    "acme",
    {
      alice: { login: "alice", teams: ["platform"], push: true },
      sam: { login: "sam", teams: ["security"], push: true },
    },
    acme.root,
  );
});
afterEach(() => {
  acme.cleanup();
  expect(gh.violations).toEqual([]);
});

const service = (token: string) => new KnowledgeService(acme.root, new IdentityProvider(loadConfig(acme.root), new GitHubClient(token, { fetch: gh.fetch })), () => NOW);
const failure = (p: Promise<unknown>) =>
  p.then(
    () => {
      throw new Error("expected a refusal");
    },
    (e: { code: string; message: string }) => ({ code: e.code, message: e.message }),
  );
/** The page as `status`, on main and in the checkout alike. */
function pageAs(status: "draft" | "deprecated") {
  const text = gh.file(DEPLOY)!.replace("status: canonical", `status: ${status}`);
  writeFileSync(join(acme.root, DEPLOY), text);
  gh.push("main", DEPLOY, text);
  return text;
}
const ONLY_VERIFY = {
  code: "forbidden",
  message: "only `verify`, by a member of @acme/platform, makes `rb-deploy-prod` canonical: propose_edit can't set `status: canonical` on a page that isn't",
};

describe("propose_edit on GitHub never makes a page canonical", () => {
  it.each(["sam", "alice"])("refuses a draft made canonical through `frontmatter`, by %s, and opens nothing", async (who) => {
    pageAs("draft");
    expect(await failure(service(who).proposeEdit({ id: "rb-deploy-prod", frontmatter: { status: "canonical" }, reason: "r" }))).toEqual(ONLY_VERIFY);
    expect(gh.createdBranches.size).toBe(0);
    expect(gh.pulls).toEqual([]);
  });

  it("refuses it through `edits`, and through the whole `content`", async () => {
    const text = pageAs("draft");
    expect(await failure(service("sam").proposeEdit({ id: "rb-deploy-prod", edits: [{ old: "status: draft", new: "status: canonical" }], reason: "r" }))).toEqual(ONLY_VERIFY);
    expect(await failure(service("sam").proposeEdit({ id: "rb-deploy-prod", content: text.replace("status: draft", "status: canonical"), reason: "r" }))).toEqual(ONLY_VERIFY);
    expect(gh.createdBranches.size).toBe(0);
  });

  it("refuses a deprecated page made canonical: its owners make it a draft, then verify it", async () => {
    pageAs("deprecated");
    expect(await failure(service("alice").proposeEdit({ id: "rb-deploy-prod", frontmatter: { status: "canonical" }, reason: "r" }))).toEqual(ONLY_VERIFY);
    expect(gh.createdBranches.size).toBe(0);
  });

  it("refuses it with a move, which builds the change as one commit", async () => {
    pageAs("draft");
    expect(await failure(service("alice").proposeEdit({ id: "rb-deploy-prod", move_to: "runbooks/deploy/production.md", frontmatter: { status: "canonical" }, reason: "r" }))).toEqual(ONLY_VERIFY);
    expect(gh.createdBranches.size).toBe(0);
  });

  it("refuses it on the caller's own open PR (`pr_number`), and leaves that PR as it was", async () => {
    pageAs("draft");
    const opened = await service("sam").proposeEdit({ id: "rb-deploy-prod", append: "## Notes\n\nOne more line.", reason: "r" });
    const head = gh.file(DEPLOY, opened.branch!);
    expect(await failure(service("sam").proposeEdit({ id: "rb-deploy-prod", pr_number: opened.pr_number!, frontmatter: { status: "canonical" }, reason: "r" }))).toEqual(ONLY_VERIFY);
    expect(gh.file(DEPLOY, opened.branch!)).toBe(head);
    expect(gh.createdBranches.size).toBe(1);
  });

  it("still opens a PR that keeps a canonical page canonical, or makes a draft deprecated", async () => {
    const r = await service("sam").proposeEdit({ id: "rb-deploy-prod", append: "## Notes\n\nOne more line.", reason: "r" });
    expect(gh.file(DEPLOY, r.branch!)).toContain("status: canonical");
    pageAs("draft");
    const d = await service("sam").proposeEdit({ id: "rb-deploy-prod", frontmatter: { status: "deprecated" }, reason: "r" });
    expect(gh.file(DEPLOY, d.branch!)).toContain("status: deprecated");
  });
});
