import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { canSee } from "../src/core/acl.js";
import { loadConfig } from "../src/core/config.js";
import { GitHubClient } from "../src/core/github.js";
import { IdentityProvider, LOCAL_IDENTITY } from "../src/core/identity.js";
import { loadRepo } from "../src/core/repo.js";
import { KnowledgeService, type ToolError } from "../src/core/service.js";
import { FakeGitHub } from "./fake-github.js";
import { acmeOnGitHub, copyAcme, fixedIdentity, NOW } from "./helpers.js";

// ui_link_targets: the pages the web editor's `[[` suggests. Only pages the viewer can see, and of
// those only the ones every reader of the edited page can see too: internal pages and the page's
// own audience. Their titles are written into the page as link text, and showing them taints the
// tab, which would refuse the PR on a page of another audience.

const USERS = {
  alice: { login: "alice", teams: ["platform"], push: true },
  sam: { login: "sam", teams: ["security"], push: true },
  pat: { login: "pat", teams: ["payments"], push: true },
  both: { login: "both", teams: ["security", "payments"], push: true },
};
type User = keyof typeof USERS;

let acme: ReturnType<typeof acmeOnGitHub>;
let gh: FakeGitHub;
beforeEach(() => {
  acme = acmeOnGitHub();
  gh = new FakeGitHub("acme/knowledge", "acme", USERS, acme.root);
});
afterEach(() => {
  acme.cleanup();
  expect(gh.violations).toEqual([]);
});

const service = (user: User) => new KnowledgeService(acme.root, new IdentityProvider(loadConfig(acme.root), new GitHubClient(user, { fetch: gh.fetch })), () => NOW);
const rejection = (p: Promise<unknown>) => p.then(() => undefined, (e: unknown) => e as ToolError);
const identityOf = (user: User) => ({ mode: "github" as const, login: user, teams: new Set(USERS[user].teams), repoAccess: true, canWrite: true });

const INTERNAL = "rb-deploy-prod";
const SECURITY = "rb-rotate-db-creds";

describe("ui_link_targets: which pages, for whom", () => {
  // About 4 s on an idle machine, for 90 service calls: its own timeout, so a loaded machine
  // or a CI runner (4–8× slower) doesn't fail it on vitest's default 20 s.
  it("never names a page the viewer can't see, for any viewer, editing any page they can see", { timeout: 60_000 }, async () => {
    const repo = loadRepo(acme.root);
    let checked = 0;
    for (const user of Object.keys(USERS) as User[]) {
      const who = identityOf(user);
      const editable = repo.pages.filter((p) => canSee(p, who));
      // Everyone sees the internal pages; sam, pat and both see their teams' too.
      expect(editable.length, user).toBeGreaterThan(20);
      for (const page of editable) {
        checked++;
        const { pages } = await service(user).uiLinkTargets({ id: page.id });
        const hidden = pages.filter((t) => !canSee(repo.byId.get(t.id)!, who));
        expect(hidden, `${user} editing ${page.id}`).toEqual([]);
        // Every page offered is internal or of the edited page's audience.
        for (const t of pages) expect(["internal", page.acl], `${user} editing ${page.id}: ${t.id}`).toContain(repo.byId.get(t.id)!.acl);
      }
    }
    expect(checked).toBe(4 * repo.pages.filter((p) => p.acl === "internal").length + 2 + 1 + 3);
  });

  it("on an internal page, offers the internal pages, with their titles and paths", async () => {
    const repo = loadRepo(acme.root);
    const r = await service("both").uiLinkTargets({ id: INTERNAL });
    expect(r.root).toBe("knowledge");
    const internal = repo.pages.filter((p) => p.acl === "internal");
    expect(r.pages.map((p) => p.id).sort()).toEqual(internal.map((p) => p.id).sort());
    const deploy = r.pages.find((p) => p.id === INTERNAL)!;
    expect(deploy).toEqual({ id: INTERNAL, title: "Deploy to production", path: "knowledge/runbooks/deploy-production.md" });
    // In title order, for the list it's shown in.
    expect(r.pages.map((p) => p.title)).toEqual([...r.pages.map((p) => p.title)].sort((a, b) => a.localeCompare(b)));
  });

  it("on a team's page, adds that team's pages, and no other team's, even for a member of both", async () => {
    const r = await service("both").uiLinkTargets({ id: SECURITY });
    const ids = r.pages.map((p) => p.id);
    expect(ids).toContain(SECURITY);
    expect(ids).toContain("pol-secrets");
    expect(ids).toContain(INTERNAL);
    expect(ids).not.toContain("svc-ledger");
  });

  it("for a new page (no id), offers internal pages only", async () => {
    const ids = (await service("both").uiLinkTargets({})).pages.map((p) => p.id);
    expect(ids).toContain(INTERNAL);
    for (const restricted of [SECURITY, "pol-secrets", "svc-ledger"]) expect(ids).not.toContain(restricted);
  });

  it("refuses a page the viewer can't see exactly as one that doesn't exist", async () => {
    const hidden = await rejection(service("alice").uiLinkTargets({ id: SECURITY }));
    const unknown = await rejection(service("alice").uiLinkTargets({ id: "rb-no-such-page" }));
    expect(hidden).toMatchObject({ code: "not_found", message: `no page with id \`${SECURITY}\`` });
    expect(unknown).toMatchObject({ code: "not_found", message: "no page with id `rb-no-such-page`" });
  });

  it("offers nothing to a viewer who can't see the repository, not even internal pages", async () => {
    const outsider = new KnowledgeService(acme.root, fixedIdentity({ mode: "github", login: "outsider", teams: new Set(), repoAccess: false, canWrite: false }), () => NOW);
    expect((await outsider.uiLinkTargets({})).pages).toEqual([]);
    expect(await rejection(outsider.uiLinkTargets({ id: INTERNAL }))).toMatchObject({ code: "not_found", message: `no page with id \`${INTERNAL}\`` });
  });

  it("works in local mode, where only internal pages are visible", async () => {
    const local = copyAcme();
    try {
      const svc = new KnowledgeService(local.root, fixedIdentity(LOCAL_IDENTITY), () => NOW);
      const repo = loadRepo(local.root);
      const ids = (await svc.uiLinkTargets({ id: INTERNAL })).pages.map((p) => p.id).sort();
      expect(ids).toEqual(repo.pages.filter((p) => p.acl === "internal").map((p) => p.id).sort());
    } finally {
      local.cleanup();
    }
  });
});

describe("ui_link_targets: titles and taint", () => {
  it("leaves editing the page possible: a tab that asked for suggestions can still open the PR", async () => {
    const both = service("both");
    await both.uiPage({ id: INTERNAL });
    const { pages } = await both.uiLinkTargets({ id: INTERNAL });
    expect(pages.length).toBeGreaterThan(5);
    await expect(both.proposeEdit({ id: INTERNAL, append: "## Notes\n\nSee also.", reason: "r" })).resolves.toMatchObject({ pr_number: expect.any(Number) });
  });

  it("leaves out an internal page whose title, as the viewer sees it, names another team's page", async () => {
    // An internal page whose title links a security page: sam sees the link, alice the placeholder.
    const rel = "knowledge/runbooks/hotfix-branch.md";
    const text = readFileSync(join(acme.root, rel), "utf8").replace(/^title: .*$/m, "title: Hotfix, see [rotation](../security/rotate-db-credentials.md)");
    writeFileSync(join(acme.root, rel), text);
    gh.push("main", rel, text);
    const forSam = await service("sam").uiLinkTargets({ id: INTERNAL });
    expect(forSam.pages.map((p) => p.id)).not.toContain("rb-hotfix");
    // On a security page, the same title names nothing outside the audience: it's offered.
    const onSecurity = await service("sam").uiLinkTargets({ id: SECURITY });
    expect(onSecurity.pages.find((p) => p.id === "rb-hotfix")?.title).toBe("Hotfix, see [rotation](../security/rotate-db-credentials.md)");
    // alice sees the title with the placeholder, which names nothing: it's offered, as she sees it.
    const forAlice = await service("alice").uiLinkTargets({ id: INTERNAL });
    expect(forAlice.pages.find((p) => p.id === "rb-hotfix")?.title).toBe("Hotfix, see [restricted page]");
    // And sam's tab, having been offered nothing of security's, still opens an internal PR.
    const sam = service("sam");
    await sam.uiLinkTargets({ id: INTERNAL });
    await expect(sam.proposeEdit({ id: INTERNAL, append: "## Notes\n\nMore.", reason: "r" })).resolves.toMatchObject({ pr_number: expect.any(Number) });
  });
});
