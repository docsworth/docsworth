import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadConfig } from "../src/core/config.js";
import { GitHubClient } from "../src/core/github.js";
import { IdentityProvider } from "../src/core/identity.js";
import { MOVE_TO_SHAPE } from "../src/core/move.js";
import { KnowledgeService, ToolError } from "../src/core/service.js";
import { FakeGitHub } from "./fake-github.js";
import { acmeOnGitHub, asPr, NOW, page } from "./helpers.js";
import { png } from "./image-fixtures.js";

// Moving a page through propose_edit's `move_to` (R1–R6, R24): one PR, one commit, the page's
// links and the links to it in pages the caller can see rewritten, and nothing about pages they
// can't see in any of it. Every test ends with the fake's write-rule check (R15).

const DEPLOY = "knowledge/runbooks/deploy-production.md";
const MOVED = "knowledge/runbooks/deploy/production.md";
const PNG = png();

let gh: FakeGitHub;
const cleanups: (() => void)[] = [];
afterEach(() => {
  cleanups.splice(0).forEach((c) => c());
  expect(gh.violations).toEqual([]);
});

/** The acme example on a fake GitHub, with `extra` files in both the checkout and main. */
function setup(extra: Record<string, string> = {}) {
  const acme = acmeOnGitHub();
  cleanups.push(acme.cleanup);
  for (const [path, content] of Object.entries(extra)) {
    mkdirSync(dirname(join(acme.root, path)), { recursive: true });
    writeFileSync(join(acme.root, path), content);
  }
  gh = new FakeGitHub(
    "acme/knowledge",
    "acme",
    {
      alice: { login: "alice", teams: ["platform"], push: true },
      sam: { login: "sam", teams: ["security"], push: true },
    },
    acme.root,
  );
  const service = (token: string) => new KnowledgeService(acme.root, new IdentityProvider(loadConfig(acme.root), new GitHubClient(token, { fetch: gh.fetch })), () => NOW);
  return { root: acme.root, service };
}
const refusal = (message: string, code = "invalid") => expect.objectContaining({ message, code });
const nothingWritten = () => {
  expect(gh.createdBranches.size).toBe(0);
  expect(gh.requests.filter((q) => q.method !== "GET")).toEqual([]);
};

describe("propose_edit move_to: a page that links to it since the server loaded", () => {
  // The linking pages are read from the load; where main has a page another way, that page is read
  // at the move's commit. "Another way" is against the bytes the load parsed: read from disk again,
  // a page that gained the link on main and in the checkout, after the load, matched itself and was
  // left out, keeping a link that the move broke.
  it("rewrites a link a page gained after the load, there and in the checkout", async () => {
    const { root, service } = setup();
    const s = service("alice");
    await s.read({ id: "rb-hotfix" }); // loaded, without the link
    const HOTFIX = "knowledge/runbooks/hotfix-branch.md";
    const linked = `${gh.file(HOTFIX)!.trimEnd()}\n\nThen [deploy it](deploy-production.md).\n`;
    gh.push("main", HOTFIX, linked);
    writeFileSync(join(root, HOTFIX), linked);
    const r = asPr(await s.proposeEdit({ id: "rb-deploy-prod", move_to: "runbooks/deploy/production.md", reason: "r" }));
    expect((r as { links_updated: string[] }).links_updated).toContain("rb-hotfix");
    expect(gh.file(HOTFIX, r.branch)).toContain("[deploy it](deploy/production.md)");
  });
});

describe("propose_edit move_to: one PR moves the page (R1, R2)", () => {
  it("moves the file, keeps the id and frontmatter, and rewrites its links and the links to it", async () => {
    const { service } = setup();
    const before = gh.file(DEPLOY)!;
    const r = asPr(await service("alice").proposeEdit({ id: "rb-deploy-prod", move_to: "runbooks/deploy/production.md", reason: "Group the deploy runbooks." }));
    expect(r).toMatchObject({ pr_url: "https://github.com/acme/knowledge/pull/1", moved: { from: DEPLOY, to: MOVED } });
    expect((r as { links_updated: string[] }).links_updated.sort()).toEqual(["adr-0002", "index", "onb-backend", "rb-deploy-legacy", "rb-rollback-deploy"].sort());
    const head = r.branch;
    expect(gh.file(DEPLOY, head)).toBeUndefined();
    const moved = gh.file(MOVED, head)!;
    // Same frontmatter bytes, the id included; only link destinations changed.
    expect(moved.slice(0, moved.indexOf("\n---\n") + 5)).toBe(before.slice(0, before.indexOf("\n---\n") + 5));
    expect(moved).toContain("[ADR-0002](../../decisions/ADR-0002-argo-rollouts.md)");
    expect(moved).toContain("[Cut a hotfix](../hotfix-branch.md)");
    expect(moved.replace(/\]\([^)]*\)/g, "]()")).toBe(before.replace(/\]\([^)]*\)/g, "]()"));
    expect(gh.file("knowledge/runbooks/rollback-deploy.md", head)).toContain("[Deploy to production](deploy/production.md)");
    expect(gh.file("knowledge/index.md", head)).toContain("[Deploy to production](runbooks/deploy/production.md)");
    expect(gh.file("knowledge/onboarding/backend-engineer.md", head)).toContain("[Deploy to production](../runbooks/deploy/production.md)");
    // One commit on main; main as it was.
    expect(gh.commits.get(gh.heads.get(head)!)!.parent).toBe(gh.heads.get("main"));
    expect(gh.file(DEPLOY)).toBe(before);
    const pr = gh.pulls[0]!;
    expect(pr.title).toBe("Move: Deploy to production");
    expect(pr.body).toContain(`**Moved:** \`${DEPLOY}\` → \`${MOVED}\``);
    expect(pr.body).toContain("**Links updated in:** ");
    expect(pr.body).toContain("Links to it written as raw HTML or as docs-site URLs, and links in pages @alice can't see in Docsworth, aren't rewritten here; `docsworth lint` reports any left broken.");
    expect(pr.body).toContain("Group the deploy runbooks.");
  });

  it("moves its attachments under the new page's .assets, as the same blobs", async () => {
    const { service } = setup();
    gh.push("main", "knowledge/runbooks/deploy-production.assets/diagram.png", PNG);
    gh.push("main", "knowledge/runbooks/deploy-production.assets/sub/flow.pdf", "%PDF-1.4\n%%EOF\n");
    const r = asPr(await service("alice").proposeEdit({ id: "rb-deploy-prod", move_to: "runbooks/deploy/production.md", reason: "r" }));
    expect(gh.fileBytes("knowledge/runbooks/deploy/production.assets/diagram.png", r.branch)).toEqual(PNG);
    expect(gh.file("knowledge/runbooks/deploy/production.assets/sub/flow.pdf", r.branch)).toBe("%PDF-1.4\n%%EOF\n");
    expect(gh.file("knowledge/runbooks/deploy-production.assets/diagram.png", r.branch)).toBeUndefined();
    // Reused, not uploaded again: no blob was created for them.
    expect(gh.requests.filter((q) => q.method === "POST" && q.path.endsWith("/git/blobs")).length).toBe(1 + 5); // the page and its five linking pages
  });

  // Round 2's finding: the hint named the new page's .assets, but the caller's text is read where
  // the page was, so following it exactly could never satisfy it.
  it("hints, for an unlinked upload with a move, a link the caller can follow as given", async () => {
    const { service } = setup();
    const upload = { id: "rb-deploy-prod", move_to: "runbooks/deploy/production.md", attachments: [{ name: "pipeline.png", data: PNG.toString("base64") }], reason: "r" };
    const err = await service("alice").proposeEdit({ ...upload, append: "No link yet." }).catch((e: Error) => e);
    expect(err).toMatchObject({ code: "invalid", message: "attachment `pipeline.png` isn't linked from the page: add `![…](deploy-production.assets/pipeline.png)`" });
    const hinted = /`(!\[…\]\([^`]+\))`/.exec((err as Error).message)![1]!;
    const r = asPr(await service("alice").proposeEdit({ ...upload, append: hinted }));
    expect(gh.fileBytes("knowledge/runbooks/deploy/production.assets/pipeline.png", r.branch)).toEqual(PNG);
  });

  it("keeps a moved attachment's executable bit (the self-review's nit)", async () => {
    const { service } = setup();
    gh.push("main", "knowledge/runbooks/deploy-production.assets/rollout.sh", "#!/bin/sh\n", "100755");
    const r = asPr(await service("alice").proposeEdit({ id: "rb-deploy-prod", move_to: "runbooks/deploy/production.md", reason: "r" }));
    expect(gh.branches.get(r.branch)!.get("knowledge/runbooks/deploy/production.assets/rollout.sh")?.mode).toBe("100755");
  });

  it("moves with an edit and an upload: the upload's link, written beside the page where it was, follows it (R7)", async () => {
    const { service } = setup();
    const r = asPr(await service("alice").proposeEdit({
      id: "rb-deploy-prod",
      move_to: "runbooks/release/ship-it.md",
      edits: [{ old: "Never `kubectl apply` by hand.", new: "Never `kubectl apply` by hand.\n\n![The pipeline](deploy-production.assets/pipeline.png)" }],
      attachments: [{ name: "pipeline.png", data: PNG.toString("base64") }],
      reason: "r",
    }));
    expect(gh.file("knowledge/runbooks/release/ship-it.md", r.branch)).toContain("![The pipeline](ship-it.assets/pipeline.png)");
    expect(gh.fileBytes("knowledge/runbooks/release/ship-it.assets/pipeline.png", r.branch)).toEqual(PNG);
    expect(gh.file("knowledge/runbooks/deploy-production.assets/pipeline.png", r.branch)).toBeUndefined();
    expect(r).toMatchObject({ attached: ["pipeline.png"] });
    expect(gh.pulls[0]!.body).toContain("**Attached:** `pipeline.png`");
  });

  it("renames in place: links to it change, its own relative links don't", async () => {
    const { service } = setup();
    const r = asPr(await service("alice").proposeEdit({ id: "rb-deploy-prod", move_to: "runbooks/ship-to-production.md", reason: "r" }));
    const moved = gh.file("knowledge/runbooks/ship-to-production.md", r.branch)!;
    expect(moved).toContain("[ADR-0002](../decisions/ADR-0002-argo-rollouts.md)");
    expect(gh.file("knowledge/runbooks/deploy-legacy.md", r.branch)).toContain("[Deploy to production](ship-to-production.md)");
  });
});

describe("pages the caller can't see (R3)", () => {
  const HIDDEN = {
    "knowledge/security/deploy-notes.md": page({ id: "rb-deploy-notes", title: "Deploy notes", owner_team: "security", acl: "security" }, "# Deploy notes\n\nSee [Deploy to production](../runbooks/deploy-production.md).\n"),
  };
  /** A move's answer, PR title, body and files, with what differs run to run (PR number, branch) taken out. */
  async function moveIn(extra: Record<string, string>) {
    const { service } = setup(extra);
    const r = asPr(await service("alice").proposeEdit({ id: "rb-deploy-prod", move_to: "runbooks/deploy/production.md", reason: "r" }));
    const pr = gh.pulls[0]!;
    const files = [...gh.branches.get(r.branch)!].filter(([path, rec]) => gh.branches.get("main")!.get(path)?.sha !== rec.sha).map(([path]) => path).sort();
    const { branch: _b, pr_url: _u, pr_number: _n, ...rest } = r as Record<string, unknown>;
    return { rest, title: pr.title, body: pr.body, files };
  }

  it("a hidden page that links to the moved one changes nothing it says or does", async () => {
    const without = await moveIn({});
    const withHidden = await moveIn(HIDDEN);
    expect(withHidden).toEqual(without);
    // And the hidden page is left as it was.
    expect(gh.file("knowledge/security/deploy-notes.md", gh.pulls[0]!.head)).toContain("../runbooks/deploy-production.md");
  });

  it("someone on that team gets it rewritten too", async () => {
    const { service } = setup({ ...HIDDEN, "knowledge/security/x.md": page({ id: "sec-x", owner_team: "security", acl: "security" }) });
    gh.users.both = { login: "both", teams: ["platform", "security"], push: true };
    const r = asPr(await service("both").proposeEdit({ id: "rb-deploy-prod", move_to: "runbooks/deploy/production.md", reason: "r" }));
    expect((r as { links_updated: string[] }).links_updated).toContain("rb-deploy-notes");
  });
});

// The merge gate's finding: the linking pages were chosen from the checkout, but the move is built
// on GitHub's commit, so a page that gained a link there first was left out, and broken.
describe("pages that changed on GitHub since the checkout", () => {
  const HOTFIX = "knowledge/runbooks/hotfix-branch.md";

  it("rewrites a visible page that gained a link on GitHub, which the checkout doesn't show yet", async () => {
    const { service } = setup();
    gh.push("main", HOTFIX, `${gh.file(HOTFIX)!}\nSee [Deploy to production](deploy-production.md).\n`);
    const r = asPr(await service("alice").proposeEdit({ id: "rb-deploy-prod", move_to: "runbooks/deploy/production.md", reason: "r" }));
    expect((r as { links_updated: string[] }).links_updated).toContain("rb-hotfix");
    expect(gh.file(HOTFIX, r.branch)).toContain("See [Deploy to production](deploy/production.md).");
  });

  it("refuses when GitHub has a page the checkout doesn't, naming nothing", async () => {
    const { service } = setup();
    gh.push("main", "knowledge/runbooks/new-page.md", page({ id: "rb-new" }, "# New\n\n[d](deploy-production.md)\n"));
    await expect(service("alice").proposeEdit({ id: "rb-deploy-prod", move_to: "runbooks/deploy/production.md", reason: "r" })).rejects.toThrow(
      refusal("main has pages the server's checkout doesn't; update the checkout, then try again", "unavailable"),
    );
    nothingWritten();
  });

  it("reads no page the caller can't see, changed on GitHub or not", async () => {
    const NOTES = "knowledge/security/deploy-notes.md";
    const { service } = setup({ [NOTES]: page({ id: "rb-deploy-notes", owner_team: "security", acl: "security" }, "# Deploy notes\n") });
    gh.push("main", NOTES, page({ id: "rb-deploy-notes", owner_team: "security", acl: "security" }, "# Deploy notes\n\n[d](../runbooks/deploy-production.md)\n"));
    const r = asPr(await service("alice").proposeEdit({ id: "rb-deploy-prod", move_to: "runbooks/deploy/production.md", reason: "r" }));
    expect((r as { links_updated: string[] }).links_updated).not.toContain("rb-deploy-notes");
    expect(gh.requests.some((q) => q.path.includes("/contents/knowledge/security/deploy-notes.md"))).toBe(false);
  });

  it("reads a knowledge root whose name starts with a dot as it's named (Codex's review of the merge gate's fixes)", async () => {
    // `.docs` beside a `docs/` holding Markdown: the scan must read `.docs`, or it finds pages the checkout "lacks".
    const { service } = setup({
      ".knowledge/config.yaml": "format: 1\nknowledge_root: .docs\ngithub:\n  org: acme\n  repo: acme/knowledge\n",
      CODEOWNERS: "/.docs/ @acme/platform\n",
      ".docs/runbooks/x.md": page({ id: "rb-x", title: "X", owner_team: "platform" }, "# X\n"),
      "docs/notes.md": "# Notes beside the root, not pages\n",
    });
    const r = asPr(await service("alice").proposeEdit({ id: "rb-x", move_to: "runbooks/y.md", reason: "r" }));
    expect(r).toMatchObject({ moved: { from: ".docs/runbooks/x.md", to: ".docs/runbooks/y.md" } });
  });

  it("refuses when GitHub lists the knowledge root only in part", async () => {
    const { service } = setup();
    gh.hideFromTrees = "glossary.md";
    await expect(service("alice").proposeEdit({ id: "rb-deploy-prod", move_to: "runbooks/deploy/production.md", reason: "r" })).rejects.toThrow(
      refusal("GitHub listed `knowledge` only in part, so the pages that link to `rb-deploy-prod` there can't all be found: try again, or move the page by hand", "unavailable"),
    );
    nothingWritten();
  });
});

describe("the destination, checked before anything is written (R4)", () => {
  it.each([
    ["outside the shape", "../escape.md", MOVE_TO_SHAPE],
    ["the page's own path", "runbooks/deploy-production.md", "`move_to` is the page's own path"],
    ["a path CODEOWNERS gives another team", "security/deploy.md", "CODEOWNERS assigns @acme/security `knowledge/security/deploy.md`, not @acme/platform: move it where @acme/platform owns"],
    ["the page's own path, as `read` gives it", "knowledge/runbooks/deploy-production.md", "`move_to` is the page's own path"],
    ["a path CODEOWNERS gives another team, as `read` gives one", "knowledge/security/deploy.md", "CODEOWNERS assigns @acme/security `knowledge/security/deploy.md`, not @acme/platform: move it where @acme/platform owns"],
    ["a page that's there, as `read` gives it", "knowledge/runbooks/rollback-deploy.md", "`runbooks/rollback-deploy.md` already exists on main"],
    ["a page that's there", "runbooks/rollback-deploy.md", "`runbooks/rollback-deploy.md` already exists on main"],
    ["under a file", "runbooks/hotfix-branch.md/x.md", "`runbooks/hotfix-branch.md` on main is a file, so `runbooks/hotfix-branch.md/x.md` can't go under it"],
  ])("refuses %s", async (_, moveTo, message) => {
    const { service } = setup();
    await expect(service("alice").proposeEdit({ id: "rb-deploy-prod", move_to: moveTo, reason: "r" })).rejects.toThrow(refusal(message));
    nothingWritten();
  });

  it("reads a path from the repository's top where it begins with the knowledge root, as `read` gives a page's", async () => {
    const { service } = setup();
    const r = asPr(await service("alice").proposeEdit({ id: "rb-deploy-prod", move_to: "knowledge/runbooks/deploy/production.md", reason: "r" }));
    expect(r).toMatchObject({ moved: { from: DEPLOY, to: MOVED } });
    expect(gh.file(MOVED, r.branch)).toContain("id: rb-deploy-prod");
  });

  it("whatever folders are there: one in the root with the root's own name is given in full", async () => {
    const inside = { "knowledge/knowledge/runbooks/x.md": page({ id: "rb-x", title: "X", owner_team: "devex" }, "# X\n") };
    const r = asPr(await setup(inside).service("alice").proposeEdit({ id: "rb-deploy-prod", move_to: "knowledge/runbooks/deploy/production.md", reason: "r" }));
    expect(r).toMatchObject({ moved: { to: MOVED } });
    // CODEOWNERS gives platform `/knowledge/runbooks/` alone, so the refusal says which of the two places was meant.
    await expect(setup(inside).service("alice").proposeEdit({ id: "rb-deploy-prod", move_to: "knowledge/knowledge/runbooks/deploy.md", reason: "r" })).rejects.toThrow(/ `knowledge\/knowledge\/runbooks\/deploy\.md`, not @acme\/platform/);
  });

  it("refuses a file there on main that the checkout doesn't have yet", async () => {
    const { service } = setup();
    gh.push("main", MOVED, "someone else's page\n");
    await expect(service("alice").proposeEdit({ id: "rb-deploy-prod", move_to: "runbooks/deploy/production.md", reason: "r" })).rejects.toThrow(refusal("`runbooks/deploy/production.md` already exists on main"));
    nothingWritten();
  });

  // The merge gate's finding: a truncated listing's missing entry isn't proof a path is free.
  it("refuses when GitHub lists the destination's directory only in part, rather than move over what it left out", async () => {
    const { service } = setup();
    gh.push("main", MOVED, "someone else's page\n");
    gh.hideFromTrees = "production.md";
    await expect(service("alice").proposeEdit({ id: "rb-deploy-prod", move_to: "runbooks/deploy/production.md", reason: "r" })).rejects.toThrow(
      refusal("GitHub listed `knowledge/runbooks/deploy` only in part, so whether `production.md` is free there can't be told: try again, or move the page by hand", "unavailable"),
    );
    nothingWritten();
  });

  it("refuses when GitHub lists a directory on the way only in part", async () => {
    const { service } = setup();
    gh.hideFromTrees = "runbooks";
    await expect(service("alice").proposeEdit({ id: "rb-deploy-prod", move_to: "runbooks/deploy/production.md", reason: "r" })).rejects.toThrow(
      refusal("GitHub listed `knowledge` only in part, so whether `runbooks` is free there can't be told: try again, or move the page by hand", "unavailable"),
    );
    nothingWritten();
  });

  it("refuses when the new place's .assets directory is there", async () => {
    const { service } = setup();
    gh.push("main", "knowledge/runbooks/deploy/production.assets/old.png", PNG);
    await expect(service("alice").proposeEdit({ id: "rb-deploy-prod", move_to: "runbooks/deploy/production.md", reason: "r" })).rejects.toThrow(refusal("`runbooks/deploy/production.assets/` already exists on main"));
    nothingWritten();
  });

  it("refuses when the page on main isn't the checkout's", async () => {
    const { service } = setup();
    gh.push("main", DEPLOY, gh.file(DEPLOY)!.replace("owner_team: platform", "owner_team: sre"));
    await expect(service("alice").proposeEdit({ id: "rb-deploy-prod", move_to: "runbooks/deploy/production.md", reason: "r" })).rejects.toThrow(
      refusal("`rb-deploy-prod` on main no longer matches the server's checkout; update the checkout, then try again", "unavailable"),
    );
    nothingWritten();
  });

  const CANT = "`rb-deploy-prod`'s attachments directory (`deploy-production.assets/`) holds a Markdown file, another `.assets` directory, a link or a submodule, which a move doesn't carry: move it by hand";
  it("refuses an attachments directory holding a page, the same whether the caller can see it or not", async () => {
    for (const acl of ["security", "internal"]) {
      const { service } = setup();
      gh.push("main", "knowledge/runbooks/deploy-production.assets/notes.md", page({ id: `nested-${acl}`, owner_team: "platform", acl }));
      await expect(service("alice").proposeEdit({ id: "rb-deploy-prod", move_to: "runbooks/deploy/production.md", reason: "r" })).rejects.toThrow(refusal(CANT));
      nothingWritten();
      cleanups.splice(0).forEach((c) => c());
    }
  });

  it.each([
    ["a link", "120000"],
    ["a submodule", "160000"],
  ])("refuses an attachments directory holding %s", async (_, mode) => {
    const { service } = setup();
    gh.push("main", "knowledge/runbooks/deploy-production.assets/x", "target", mode);
    await expect(service("alice").proposeEdit({ id: "rb-deploy-prod", move_to: "runbooks/deploy/production.md", reason: "r" })).rejects.toThrow(refusal(CANT));
    nothingWritten();
  });

  it("refuses a move that would change more than 20 files, counting only pages the caller can see (R24)", async () => {
    const linkers = Object.fromEntries(
      Array.from({ length: 19 }, (_, i) => [`knowledge/runbooks/linker-${i}.md`, page({ id: `rb-linker-${i}`, owner_team: "platform" }, "[d](deploy-production.md)\n")]),
    );
    const { service } = setup(linkers);
    await expect(service("alice").proposeEdit({ id: "rb-deploy-prod", move_to: "runbooks/deploy/production.md", reason: "r" })).rejects.toThrow(
      refusal("this move would change 26 files, and a Docsworth PR changes at most 20: move it by hand"),
    );
    nothingWritten();
  });

  // A file named with a literal `%23`: Docsworth's reading (decodeURI) names it, a browser's names `odd#name.md`.
  // Redaction reads it both ways too, and fails closed: `read` shows the caller `[restricted page]`
  // there, so the refusal names it so.
  it("refuses a link in a linking page that two readings name differently, naming it as the caller sees it", async () => {
    const { service } = setup({
      "knowledge/runbooks/odd%23name.md": page({ id: "rb-odd", owner_team: "platform" }),
      "knowledge/runbooks/links-odd.md": page({ id: "rb-links-odd", owner_team: "platform" }, "[odd](odd%23name.md)\n"),
    });
    expect((await service("alice").read({ id: "rb-links-odd" })).content).toContain("[restricted page]");
    await expect(service("alice").proposeEdit({ id: "rb-odd", move_to: "runbooks/odd.md", reason: "r" })).rejects.toThrow(
      refusal("a link in `rb-links-odd` (`[restricted page]`) can't be rewritten to follow the move: change it first, or move the page by hand"),
    );
    nothingWritten();
  });

  it("refuses a link a browser reads as the moved page where Docsworth reads another, from a page only that reading finds (Codex's branch review)", async () => {
    const { service } = setup({
      "knowledge/runbooks/odd#name.md": page({ id: "rb-odd", owner_team: "platform" }),
      "knowledge/runbooks/links-odd.md": page({ id: "rb-links-odd", owner_team: "platform" }, "[odd](odd%23name.md)\n"),
    });
    // Redaction reads it both ways too, and the browser's names a page alice sees: it's shown as written.
    expect((await service("alice").read({ id: "rb-links-odd" })).content).toContain("[odd](odd%23name.md)");
    await expect(service("alice").proposeEdit({ id: "rb-odd", move_to: "runbooks/odd.md", reason: "r" })).rejects.toThrow(
      refusal("a link in `rb-links-odd` (`odd%23name.md`) can't be rewritten to follow the move: change it first, or move the page by hand"),
    );
    nothingWritten();
  });

  it("refuses a link on the moved page it can't rewrite, naming one the caller can't see as they see it", async () => {
    const { root, service } = setup({ "knowledge/security/sec%23ret.md": page({ id: "sec-odd", owner_team: "security", acl: "security" }) });
    // On main and in the checkout alike, so the page matches.
    gh.push("main", DEPLOY, `${gh.file(DEPLOY)!}\n[s](../security/sec%23ret.md)\n`);
    writeFileSync(join(root, DEPLOY), gh.file(DEPLOY)!);
    await expect(service("alice").proposeEdit({ id: "rb-deploy-prod", move_to: "runbooks/deploy/production.md", reason: "r" })).rejects.toThrow(
      refusal("a link on `rb-deploy-prod` (`[restricted page]`) can't be rewritten for its new place: change it first, or move the page by hand"),
    );
    nothingWritten();
  });

  it("refuses a link on the moved page that leaves the repo, naming it as written", async () => {
    const { root, service } = setup();
    gh.push("main", DEPLOY, `${gh.file(DEPLOY)!}\n[out](../../../outside.md)\n`);
    writeFileSync(join(root, DEPLOY), gh.file(DEPLOY)!);
    await expect(service("alice").proposeEdit({ id: "rb-deploy-prod", move_to: "runbooks/deploy/production.md", reason: "r" })).rejects.toThrow(
      refusal("a link on `rb-deploy-prod` (`../../../outside.md`) can't be rewritten for its new place: change it first, or move the page by hand"),
    );
    nothingWritten();
  });

  it.each([
    ["polish", { polish: true, edits: [{ old: "a", new: "b" }] }, "a polish keeps every link as written, so it can't go with `move_to`"],
    ["pr_number", { pr_number: 1 }, "`move_to` can't go with `pr_number`: a PR that moves a page can't be updated here; open a new one"],
  ])("refuses move_to with %s before GitHub is asked anything", async (_, extra, message) => {
    const { service } = setup();
    const n = gh.requests.length;
    await expect(service("alice").proposeEdit({ id: "rb-deploy-prod", move_to: "runbooks/deploy/production.md", reason: "r", ...extra })).rejects.toThrow(refusal(message));
    expect(gh.requests.length).toBe(n);
  });
});

describe("taint (R6)", () => {
  const FIXTURES = {
    "knowledge/security/vault.md": page({ id: "sec-vault", title: "Vault", owner_team: "security", acl: "security" }, "# Vault\n"),
    "knowledge/security/overview.md": page({ id: "sec-overview", title: "Overview", owner_team: "security" }, "See [the vault](vault.md).\n"),
  };
  it("a session that read a team's page moves that team's page, linked from an internal one", async () => {
    const { service } = setup(FIXTURES);
    const sam = service("sam");
    await sam.read({ id: "sec-vault" });
    const r = asPr(await sam.proposeEdit({ id: "sec-vault", move_to: "security/vault-v2.md", reason: "r" }));
    expect((r as { links_updated: string[] }).links_updated).toEqual(["sec-overview"]);
    expect(gh.file("knowledge/security/overview.md", r.branch)).toContain("[the vault](vault-v2.md)");
  });

  it("and can't move a page of a broader audience", async () => {
    const { service } = setup(FIXTURES);
    const sam = service("sam");
    await sam.read({ id: "sec-vault" });
    await expect(sam.proposeEdit({ id: "sec-overview", move_to: "security/overview-2.md", reason: "r" })).rejects.toThrow(
      refusal("this session read pages restricted to @acme/security; propose_edit can only target pages with the same audience (this page is `internal`)", "forbidden"),
    );
    nothingWritten();
  });
});

describe("hidden and unknown ids", () => {
  it("are the same not-found", async () => {
    const { service } = setup();
    const errs = await Promise.all(["rb-rotate-db-creds", "no-such-page"].map((id) => service("alice").proposeEdit({ id, move_to: "runbooks/x.md", reason: "r" }).catch((e: ToolError) => [e.code, e.message.replace(id, "<id>")])));
    expect(errs[0]).toEqual(errs[1]);
    expect(errs[0]).toEqual(["not_found", "no page with id `<id>`"]);
  });
});
