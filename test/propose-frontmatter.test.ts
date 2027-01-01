import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";
import { loadConfig } from "../src/core/config.js";
import { GitHubClient } from "../src/core/github.js";
import { IdentityProvider } from "../src/core/identity.js";
import { KnowledgeService } from "../src/core/service.js";
import { EDITABLE_FIELDS, type FieldChanges } from "../src/core/writes.js";
import { FakeGitHub } from "./fake-github.js";
import { acmeOnGitHub, NOW, readAndVerify } from "./helpers.js";

// propose_edit's `frontmatter`: the server sets the fields on the page as it is on the default
// branch, in a PR like any other write, and never says anything of a page the caller can't see.

const DEPLOY = "knowledge/runbooks/deploy-production.md";
const INDEX = "knowledge/index.md"; // links to security's pages, which alice can't see
// What would name the security-only page alice can't see.
const HIDDEN = ["rb-rotate-db-creds", "rotate-db-credentials", "Rotate database credentials"];

const fm = (lines: string[], body = "# Page\n\nText.\n") => `---\n${lines.join("\n")}\n---\n${body}`;
const PAGE = (id: string, title: string, extra: string[], body?: string) =>
  fm([`title: ${title}`, `id: ${id}`, "type: runbook", "status: canonical", "owner_team: platform", "last_verified: 2026-10-20", "review_every: 90d", ...extra], body);
const FIXTURES: Record<string, string> = {
  // Names the hidden page in `supersedes`, which read filters.
  "knowledge/runbooks/old-rotation.md": PAGE("rb-old-rotation", "Old rotation", ["supersedes: [rb-rotate-db-creds] # the new one", "description: Replaced."]),
  // A description that links to the hidden page.
  "knowledge/runbooks/rotation-notes.md": PAGE("rb-rotation-notes", "Rotation notes", ["description: See [the rotation](../security/rotate-db-credentials.md) first."]),
  // A description that's only a reference definition to it: redacted to nothing at all.
  "knowledge/runbooks/rotation-ref.md": PAGE("rb-rotation-ref", "Rotation ref", ["description: \"[rotation]: ../security/rotate-db-credentials.md\""]),
  // Descriptions that name the hidden page in forms the link collectors don't read: an HTML
  // anchor, and an absolute URL to its file on GitHub.
  "knowledge/runbooks/rotation-html.md": PAGE("rb-rotation-html", "Rotation html", [`description: 'See <a href="../security/rotate-db-credentials.md">the rotation</a> first.'`]),
  "knowledge/runbooks/rotation-url.md": PAGE("rb-rotation-url", "Rotation url", ['description: "See https://github.com/acme/knowledge/blob/main/knowledge/security/rotate-db-credentials.md first."']),
  // Bodies that name the hidden page as a Markdown link, an HTML anchor, and an absolute URL.
  "knowledge/runbooks/body-md.md": PAGE("rb-body-md", "Body md", [], "# Body md\n\nSee [the rotation](../security/rotate-db-credentials.md) first.\n"),
  "knowledge/runbooks/body-html.md": PAGE("rb-body-html", "Body html", [], '# Body html\n\nSee <a href="../security/rotate-db-credentials.md">the rotation</a> first.\n'),
  "knowledge/runbooks/body-url.md": PAGE("rb-body-url", "Body url", [], "# Body url\n\nSee https://github.com/acme/knowledge/blob/main/knowledge/security/rotate-db-credentials.md first.\n"),
  // No description, a comment on a value, and a quoted status.
  "knowledge/runbooks/plain.md": PAGE("rb-plain", "Plain page", []).replace("status: canonical", 'status: "canonical" # set by hand'),
};

let acme: ReturnType<typeof acmeOnGitHub>;
let gh: FakeGitHub;
beforeEach(() => {
  acme = acmeOnGitHub();
  for (const [path, text] of Object.entries(FIXTURES)) writeFileSync(join(acme.root, path), text);
  gh = new FakeGitHub(
    "acme/knowledge",
    "acme",
    {
      alice: { login: "alice", teams: ["platform"], push: true },
      sam: { login: "sam", teams: ["security"], push: true },
      pat: { login: "pat", teams: ["security", "payments"], push: true },
    },
    acme.root,
  );
});
afterEach(() => {
  acme.cleanup();
  expect(gh.violations).toEqual([]);
});

const service = (token: string) => new KnowledgeService(acme.root, new IdentityProvider(loadConfig(acme.root), new GitHubClient(token, { fetch: gh.fetch })), () => NOW);
/** A write's refusal when the page on main isn't the one the checkout resolved, as moves and verify already said. */
const STALE = { code: "unavailable", message: "`rb-deploy-prod` on main no longer matches the server's checkout; update the checkout, then try again" };

const failure = (p: Promise<unknown>) => p.then(
  () => {
    throw new Error("expected a refusal");
  },
  (e: { code: string; message: string }) => ({ code: e.code, message: e.message }),
);
const commitMessage = () => (gh.requests.find((q) => q.method === "PUT")?.body as { message: string }).message;

describe("propose_edit with frontmatter", () => {
  it("sets the fields on the default branch's file, in a PR, changing only their lines", async () => {
    const main = gh.file(DEPLOY)!;
    const r = await service("alice").proposeEdit({ id: "rb-deploy-prod", frontmatter: { status: "deprecated", review_every: "30d" }, reason: "Replaced by the Argo runbook." });
    expect(gh.file(DEPLOY)).toBe(main);
    expect(gh.file(DEPLOY, r.branch)).toBe(main.replace("status: canonical", "status: deprecated").replace("review_every: 90d", "review_every: 30d"));
    expect(gh.pulls).toHaveLength(1);
    expect(gh.pulls[0]).toMatchObject({ head: r.branch, base: "main", title: "Retire: Deploy to production" });
    expect(gh.pulls[0]!.body).toContain("**Fields changed:** review_every, status");
    expect(commitMessage()).toMatch(/^docs\(rb-deploy-prod\): retire\n\nReplaced by the Argo runbook\.\n\nDocsworth-Agent: yes$/);
  });

  it("names the fields the PR changes from the default branch's, whichever argument changed them (self-review)", async () => {
    // The edits retire the page, and frontmatter says so too: the PR is still a retirement.
    await service("alice").proposeEdit({ id: "rb-deploy-prod", edits: [{ old: "status: canonical\n", new: "status: deprecated\n" }], frontmatter: { status: "deprecated" }, reason: "r" });
    expect(gh.pulls[0]!.title).toBe("Retire: Deploy to production");
    expect(gh.pulls[0]!.body).toContain("**Fields changed:** status");
  });

  it("says the field names in the PR, never the values: page text there would render", async () => {
    await service("alice").proposeEdit({ id: "rb-deploy-prod", frontmatter: { title: "Deploy @acme/security now", description: "See [x](https://evil.example)" }, reason: "r" });
    expect(gh.pulls[0]!.title).toBe("Proposed edit: Deploy to production");
    expect(gh.pulls[0]!.body).toContain("**Fields changed:** description, title");
    expect(gh.pulls[0]!.body).not.toMatch(/@acme\/security now|evil\.example/);
    expect(commitMessage()).toMatch(/^docs\(rb-deploy-prod\): proposed edit\n/);
  });

  it("takes edits, a body or an append with it, in one PR", async () => {
    const main = gh.file(DEPLOY)!;
    const s = service("alice");
    const a = await s.proposeEdit({ id: "rb-deploy-prod", edits: [{ old: "for at least 30 minutes", new: "for at least 45 minutes" }], frontmatter: { review_every: "30d" }, reason: "r" });
    expect(gh.file(DEPLOY, a.branch)).toBe(main.replace("for at least 30 minutes", "for at least 45 minutes").replace("review_every: 90d", "review_every: 30d"));
    const b = await s.proposeEdit({ id: "rb-deploy-prod", append: "## Retired\n\nUse the Argo runbook.", frontmatter: { status: "deprecated" }, reason: "r" });
    expect(gh.file(DEPLOY, b.branch)).toBe(`${main.replace("status: canonical", "status: deprecated").trimEnd()}\n\n## Retired\n\nUse the Argo runbook.\n`);
    const c = await s.proposeEdit({ id: "rb-deploy-prod", body: "# Deploy to production\n\nRetired.\n", frontmatter: { status: "deprecated" }, reason: "r" });
    expect(gh.file(DEPLOY, c.branch)).toBe(`${main.slice(0, main.indexOf("\n---\n") + 5).replace("status: canonical", "status: deprecated")}# Deploy to production\n\nRetired.\n`);
    expect(gh.pulls).toHaveLength(3);
  });

  it.each([
    [{ content: "x" }, "`frontmatter` can't go with `content`, which is the whole file: set the fields in it"],
    [{ polish: true, body: "x" }, "a polish keeps the frontmatter as it is, so it can't set `frontmatter`"],
  ])("refuses %j with it, before any branch exists", async (extra, message) => {
    expect(await failure(service("alice").proposeEdit({ id: "rb-deploy-prod", frontmatter: { status: "draft" }, reason: "r", ...extra }))).toEqual({ code: "invalid", message });
    expect(gh.createdBranches.size).toBe(0);
  });

  it.each([
    [{}, "`frontmatter` is empty"],
    [{ status: "retired" }, "`status` must be canonical, draft or deprecated"],
    [{ acl: "security" }, "propose_edit may not change `acl`"],
    [{ owner_team: "security" }, "propose_edit may not change `owner_team`"],
    [{ last_verified: "2026-11-02" }, "propose_edit may not change `last_verified`; owners bump it with the verify tool"],
    [{ applies_to: [] }, "`frontmatter` can't change `applies_to`; edit the page's text with `edits` instead"],
    [{ supersedes: [] }, "`supersedes` must be `{ add, remove }`, each a list of page ids"],
    [{ title: "See [restricted page]" }, "`title` can't hold `[restricted page]`, which `read` shows in place of a link you can't see"],
    [{ description: "[restricted page]" }, "`description` can't hold `[restricted page]`, which `read` shows in place of a link you can't see"],
  ])("refuses frontmatter %j with its message, before GitHub is asked anything", async (frontmatter, message) => {
    expect(await failure(service("alice").proposeEdit({ id: "rb-deploy-prod", frontmatter: frontmatter as FieldChanges, reason: "r" }))).toEqual({ code: "invalid", message });
    expect(gh.requests).toEqual([]);
  });

  it("asks for frontmatter among the changes when none is given", async () => {
    expect(await failure(service("alice").proposeEdit({ id: "rb-deploy-prod", reason: "r" }))).toEqual({
      code: "invalid",
      message: "give exactly one of `edits`, `body`, `content` or `append`, or `frontmatter`",
    });
  });

  it("refuses an append to a page whose frontmatter on the default branch doesn't parse", async () => {
    // Its audience there can't be read, so it can't be told from a page narrowed since the load
    // (it once appended, as an append writes nothing in the frontmatter). Updated, the checkout
    // wouldn't load it either.
    gh.push("main", DEPLOY, gh.file(DEPLOY)!.replace("supersedes: [rb-deploy-legacy]", "supersedes: [rb-deploy-legacy"));
    expect(await failure(service("alice").proposeEdit({ id: "rb-deploy-prod", append: "One more line.", reason: "r" }))).toEqual(STALE);
    expect(gh.createdBranches.size).toBe(0);
  });

  // The PR path's: a draft's verify. A canonical page's is a record, which always says something.
  // This was an empty change: a draft's verify only renewed the date, and main had today's. Now verify
  // makes a draft canonical, and refuses unless main's file is the one read, so a draft's verify always
  // changes something. What it meets here instead, a main that isn't the checkout, is refused as such.
  it("verify where main isn't the text read is unavailable, not an internal error, and opens nothing (self-review)", async () => {
    const canonical = gh.file(DEPLOY)!;
    writeFileSync(join(acme.root, DEPLOY), canonical.replace("status: canonical", "status: draft"));
    gh.push("main", DEPLOY, canonical.replace("last_verified: 2026-10-15", "last_verified: 2026-11-02"));
    expect(await failure(readAndVerify(service("alice"), "rb-deploy-prod"))).toEqual({ code: "unavailable", message: "`rb-deploy-prod` on main isn't the text you read; update the checkout (a change it has to the page must be merged first), read it again, then verify" });
    expect(gh.createdBranches.size).toBe(0);
  });

  it("still needs a reason, and still refuses a page the caller can't see as it refuses an unknown one", async () => {
    expect(await failure(service("alice").proposeEdit({ id: "rb-deploy-prod", frontmatter: { status: "draft" }, reason: " " }))).toEqual({ code: "invalid", message: "a reason is required" });
    const hidden = await failure(service("alice").proposeEdit({ id: "rb-rotate-db-creds", frontmatter: { status: "draft" }, reason: "r" }));
    const unknown = await failure(service("alice").proposeEdit({ id: "zz-unknown", frontmatter: { status: "draft" }, reason: "r" }));
    expect(hidden).toEqual({ code: "not_found", message: "no page with id `rb-rotate-db-creds`" });
    expect(unknown).toEqual({ code: "not_found", message: "no page with id `zz-unknown`" });
  });

  it("applies to the default branch as it is now: a field someone changed there since survives", async () => {
    gh.push("main", DEPLOY, gh.file(DEPLOY)!.replace("title: Deploy to production", "title: Deploying to production"));
    const r = await service("alice").proposeEdit({ id: "rb-deploy-prod", frontmatter: { status: "deprecated" }, reason: "r" });
    const branch = gh.file(DEPLOY, r.branch)!;
    expect(branch).toContain("title: Deploying to production");
    expect(branch).toContain("status: deprecated");
  });

  it("leaves a field that's already the value alone, quoting and comment included", async () => {
    const main = gh.file("knowledge/runbooks/plain.md")!;
    const r = await service("alice").proposeEdit({ id: "rb-plain", frontmatter: { status: "canonical", review_every: "30d" }, reason: "r" });
    expect(gh.file("knowledge/runbooks/plain.md", r.branch)).toBe(main.replace("review_every: 90d", "review_every: 30d"));
    expect(main).toContain('status: "canonical" # set by hand');
  });

  it("keeps a description longer than the form takes, while another field changes (self-review)", async () => {
    const path = "knowledge/runbooks/plain.md";
    const long = `description: ${"d".repeat(400)}`;
    gh.push("main", path, gh.file(path)!.replace("review_every: 90d", `review_every: 90d\n${long}`));
    const r = await service("alice").proposeEdit({ id: "rb-plain", frontmatter: { status: "draft" }, reason: "r" });
    expect(gh.file(path, r.branch)).toContain(`\n${long}\n`);
  });

  it.each([
    [{ old: "review_every: 90d", new: "review_every: quarterly" }, "`review_every` isn't valid after your `edits`; fix it there"],
    [{ old: "supersedes: [rb-deploy-legacy]", new: "supersedes: [rb-deploy-legacy" }, "this page's frontmatter after your `edits` can't be changed field by field; make the field changes in your `edits` too"],
  ])("blames the caller's own edits, not the default branch, when they broke the frontmatter (self-review)", async (e, message) => {
    expect(await failure(service("alice").proposeEdit({ id: "rb-deploy-prod", edits: [e], frontmatter: { status: "draft" }, reason: "r" }))).toEqual({ code: "invalid", message });
    expect(gh.createdBranches.size).toBe(0);
  });

  it("says when nothing would change: it's already like that on the default branch", async () => {
    gh.push("main", DEPLOY, gh.file(DEPLOY)!.replace("status: canonical", "status: deprecated"));
    expect(await failure(service("alice").proposeEdit({ id: "rb-deploy-prod", frontmatter: { status: "deprecated" }, reason: "r" }))).toEqual({ code: "invalid", message: "the change is empty" });
    expect(await failure(service("alice").proposeEdit({ id: "rb-plain", frontmatter: { description: null }, reason: "r" }))).toEqual({ code: "invalid", message: "the change is empty" });
    expect(gh.createdBranches.size).toBe(0);
  });

  it("adds a description to a page with none, and removes one", async () => {
    const plain = gh.file("knowledge/runbooks/plain.md")!;
    const a = await service("alice").proposeEdit({ id: "rb-plain", frontmatter: { description: "Restart a plain thing." }, reason: "r" });
    expect(gh.file("knowledge/runbooks/plain.md", a.branch)).toBe(plain.replace("review_every: 90d\n", "review_every: 90d\ndescription: Restart a plain thing.\n"));
    const main = gh.file(DEPLOY)!;
    const b = await service("alice").proposeEdit({ id: "rb-deploy-prod", frontmatter: { description: null }, reason: "r" });
    expect(gh.file(DEPLOY, b.branch)).toBe(main.replace("description: Ship a service to production with Shipyard and an Argo canary.\n", ""));
  });

  it("is refused where the default branch's frontmatter can't be read, saying nothing of its YAML", async () => {
    // Refused before the fields are set: a page whose YAML doesn't parse isn't the page resolved.
    gh.push("main", DEPLOY, gh.file(DEPLOY)!.replace("supersedes: [rb-deploy-legacy]", "supersedes: [rb-deploy-legacy\nstray: ]"));
    const err = await failure(service("alice").proposeEdit({ id: "rb-deploy-prod", frontmatter: { status: "draft" }, reason: "r" }));
    expect(err).toEqual(STALE);
    expect(gh.createdBranches.size).toBe(0);
  });
});

describe("propose_edit with frontmatter, and pages the caller can't see", () => {
  it("takes frontmatter alone, and with an append or edits, on a page that hides links", async () => {
    const s = service("alice");
    const main = gh.file(INDEX)!;
    const a = await s.proposeEdit({ id: "index", frontmatter: { review_every: "30d" }, reason: "r" });
    expect(gh.file(INDEX, a.branch)).toBe(main.replace("review_every: 90d", "review_every: 30d"));
    const b = await s.proposeEdit({ id: "index", frontmatter: { review_every: "30d" }, append: "One more line.", reason: "r" });
    expect(gh.file(INDEX, b.branch)).toBe(`${main.replace("review_every: 90d", "review_every: 30d").trimEnd()}\n\nOne more line.\n`);
    const c = await s.proposeEdit({ id: "index", frontmatter: { review_every: "30d" }, edits: [{ old: "Start here. Every page below", new: "Start here. Each page below" }], reason: "r" });
    expect(gh.file(INDEX, c.branch)).toBe(main.replace("review_every: 90d", "review_every: 30d").replace("Start here. Every page below", "Start here. Each page below"));
    // Still no whole body written from the redacted view.
    expect((await failure(s.proposeEdit({ id: "index", frontmatter: { review_every: "30d" }, body: "x", reason: "r" }))).message).toMatch(/^this page links to pages you can't see/);
  });

  it("keeps a hidden page in supersedes, and names it nowhere it answers", async () => {
    const s = service("alice");
    const path = "knowledge/runbooks/old-rotation.md";
    const r = await s.proposeEdit({ id: "rb-old-rotation", frontmatter: { status: "deprecated" }, reason: "r" });
    expect(gh.file(path, r.branch)).toBe(gh.file(path)!.replace("status: canonical", "status: deprecated"));
    expect(gh.file(path, r.branch)).toContain("supersedes: [rb-rotate-db-creds] # the new one");
    const refusals = [
      await failure(s.proposeEdit({ id: "rb-old-rotation", frontmatter: { status: "retired" }, reason: "r" })),
      await failure(s.proposeEdit({ id: "rb-old-rotation", frontmatter: { supersedes: [] } as FieldChanges, reason: "r" })),
    ];
    gh.push("main", path, gh.file(path)!.replace("review_every: 90d", "review_every: quarterly"));
    refusals.push(await failure(s.proposeEdit({ id: "rb-old-rotation", frontmatter: { status: "draft" }, reason: "r" })));
    gh.push("main", path, gh.file(path)!.replace("supersedes: [rb-rotate-db-creds]", "supersedes: [rb-rotate-db-creds"));
    refusals.push(await failure(s.proposeEdit({ id: "rb-old-rotation", frontmatter: { status: "draft" }, reason: "r" })));
    const said = JSON.stringify({ r, refusals, pulls: gh.pulls.map((p) => ({ title: p.title, body: p.body })), ui: await s.uiPage({ id: "rb-old-rotation" }) });
    for (const h of HIDDEN) expect(said).not.toContain(h);
  });

  // The frontmatter can name a page the caller can't see where their view shows nothing of
  // it: a `supersedes` id `read` leaves out, or a description `ui_page` shows redacted. A whole
  // new `content` written from that view would drop them, as one written over a body that
  // hides links would (found by the frontmatter form's reviews).
  const CONTENT_REFUSED = {
    code: "invalid",
    message: "this page's frontmatter names pages you can't see, so a whole new `content` written from your view would drop them; propose the text with `body` or `edits`, and fields with `frontmatter`, instead",
  };
  const OLD_ROTATION = "knowledge/runbooks/old-rotation.md";

  it.each([
    ["rb-old-rotation", OLD_ROTATION],
    ["rb-rotation-notes", "knowledge/runbooks/rotation-notes.md"],
    ["rb-rotation-html", "knowledge/runbooks/rotation-html.md"],
    ["rb-rotation-url", "knowledge/runbooks/rotation-url.md"],
    ["rb-rotation-ref", "knowledge/runbooks/rotation-ref.md"],
  ])("refuses a whole new content for %s, whose frontmatter names a page alice can't see, before any branch", async (id, path) => {
    const s = service("alice");
    // Its body hides nothing: that rule doesn't apply.
    expect((await s.read({ id })).content).not.toContain("[restricted page]");
    // Written from her view (no hidden id, no description), or with them kept: refused alike.
    const fromView = gh.file(path)!.replace(/^(supersedes|description):.*\n/gm, "").replace("Text.", "New text.");
    expect(fromView).not.toMatch(/rotate-db-cred/);
    expect(await failure(s.proposeEdit({ id, content: fromView, reason: "r" }))).toEqual(CONTENT_REFUSED);
    expect(await failure(s.proposeEdit({ id, content: gh.file(path)!.replace("Text.", "New text."), reason: "r" }))).toEqual(CONTENT_REFUSED);
    expect(await failure(s.proposeEdit({ id, content: gh.file(path)!, polish: true, reason: "r" }))).toEqual(CONTENT_REFUSED);
    expect(gh.createdBranches.size).toBe(0);
    // A new body keeps the frontmatter as the default branch has it, so it's taken.
    const r = await s.proposeEdit({ id, body: "# Page\n\nNew text.\n", reason: "r" });
    expect(gh.file(path, r.branch)).toBe(gh.file(path)!.replace("Text.", "New text."));
  });

  it("takes a whole new content from someone who can see every page the frontmatter names", async () => {
    const content = gh.file(OLD_ROTATION)!.replace("Text.", "New text.");
    const r = await service("sam").proposeEdit({ id: "rb-old-rotation", content, reason: "r" });
    expect(gh.file(OLD_ROTATION, r.branch)).toBe(content);
  });

  it("takes a whole new content where the frontmatter names only pages alice can see", async () => {
    const content = gh.file(DEPLOY)!.replace("for at least 30 minutes", "for at least 45 minutes");
    expect(content).toContain("supersedes: [rb-deploy-legacy]");
    const r = await service("alice").proposeEdit({ id: "rb-deploy-prod", content, reason: "r" });
    expect(gh.file(DEPLOY, r.branch)).toBe(content);
  });

  it("reads the frontmatter on the default branch, not the checkout's", async () => {
    // Upstream, the deploy page came to supersede the hidden page too; alice's copy doesn't.
    gh.push("main", DEPLOY, gh.file(DEPLOY)!.replace("supersedes: [rb-deploy-legacy]", "supersedes: [rb-deploy-legacy, rb-rotate-db-creds]"));
    const content = gh.file(DEPLOY)!.replace("for at least 30 minutes", "for at least 45 minutes");
    expect(await failure(service("alice").proposeEdit({ id: "rb-deploy-prod", content, reason: "r" }))).toEqual(CONTENT_REFUSED);
  });

  // A `supersedes` that isn't a list of ids doesn't load as a page, so it's refused as one that
  // isn't the page resolved, before its text is read; a field read never shows does load.
  it.each([
    ["a field read never shows", "review_every: 90d\nsee_also: ../security/rotate-db-credentials.md", CONTENT_REFUSED],
    ["one supersedes id, not a list", "supersedes: rb-rotate-db-creds", STALE],
    ["a supersedes entry that isn't an id", "supersedes: [{ id: rb-rotate-db-creds }]", STALE],
  ])("refuses a whole new content where the frontmatter names a hidden page in %s", async (_, line, refused) => {
    const key = line.startsWith("supersedes") ? "supersedes: [rb-deploy-legacy]" : "review_every: 90d";
    gh.push("main", DEPLOY, gh.file(DEPLOY)!.replace(key, line));
    const content = gh.file(DEPLOY)!.replace("for at least 30 minutes", "for at least 45 minutes");
    expect(await failure(service("alice").proposeEdit({ id: "rb-deploy-prod", content, reason: "r" }))).toEqual(refused);
    expect(gh.createdBranches.size).toBe(0);
  });

  it("reads a frontmatter value that holds itself once, and takes the content (an anchor and its alias)", async () => {
    gh.push("main", DEPLOY, gh.file(DEPLOY)!.replace("review_every: 90d", "review_every: 90d\nloop: &x { again: *x, see: ../runbooks/rollback-deploy.md }"));
    const content = gh.file(DEPLOY)!.replace("for at least 30 minutes", "for at least 45 minutes");
    const r = await service("alice").proposeEdit({ id: "rb-deploy-prod", content, reason: "r" });
    expect(gh.file(DEPLOY, r.branch)).toBe(content);
  });

  it("refuses a whole new content where the frontmatter on the default branch can't be read", async () => {
    // Its supersedes could name a page alice can't see, and nothing can tell.
    gh.push("main", DEPLOY, gh.file(DEPLOY)!.replace("supersedes: [rb-deploy-legacy]", "supersedes: [rb-deploy-legacy, rb-rotate-db-creds"));
    // Refused before its text is read, as a page that isn't the one resolved.
    expect(await failure(service("alice").proposeEdit({ id: "rb-deploy-prod", content: "---\ntitle: Deploy\n---\n# Deploy\n", reason: "r" }))).toEqual(STALE);
    expect(gh.createdBranches.size).toBe(0);
  });

  it("counts a supersedes id read leaves out because its page doesn't load", async () => {
    // A page whose frontmatter is invalid: its ACL can't be read, so read never names its id.
    writeFileSync(join(acme.root, "knowledge/runbooks/broken.md"), "---\ntitle: Broken\nid: rb-broken\ntype: runbook\n---\n# Broken\n");
    gh.push("main", DEPLOY, gh.file(DEPLOY)!.replace("supersedes: [rb-deploy-legacy]", "supersedes: [rb-deploy-legacy, rb-broken]"));
    const s = service("alice");
    expect(await s.read({ id: "rb-deploy-prod" })).toMatchObject({ supersedes: ["rb-deploy-legacy"] });
    const content = gh.file(DEPLOY)!.replace("for at least 30 minutes", "for at least 45 minutes");
    expect(await failure(s.proposeEdit({ id: "rb-deploy-prod", content, reason: "r" }))).toEqual(CONTENT_REFUSED);
  });

  it("shows a description's link to a hidden page redacted, and won't replace it from that view", async () => {
    const s = service("alice");
    const path = "knowledge/runbooks/rotation-notes.md";
    const ui = await s.uiPage({ id: "rb-rotation-notes" });
    expect(ui).toMatchObject({ description: "See [restricted page] first.", description_redacted: true });
    for (const h of HIDDEN) expect(JSON.stringify(ui)).not.toContain(h);
    // Another field: the description stays byte for byte.
    const r = await s.proposeEdit({ id: "rb-rotation-notes", frontmatter: { status: "draft" }, reason: "r" });
    expect(gh.file(path, r.branch)).toBe(gh.file(path)!.replace("status: canonical", "status: draft"));
    // The description itself, changed or removed: refused, naming nothing.
    const REFUSED = { code: "invalid", message: "this page's description links to a page you can't see, so it can't be replaced from your view" };
    expect(await failure(s.proposeEdit({ id: "rb-rotation-notes", frontmatter: { description: "Just notes." }, reason: "r" }))).toEqual(REFUSED);
    expect(await failure(s.proposeEdit({ id: "rb-rotation-notes", frontmatter: { description: null }, reason: "r" }))).toEqual(REFUSED);
    expect(gh.createdBranches.size).toBe(1);
  });

  it("lets someone who can see the linked page see the description, and change it", async () => {
    const ui = await service("sam").uiPage({ id: "rb-rotation-notes" });
    expect(ui).toMatchObject({ description: "See [the rotation](../security/rotate-db-credentials.md) first." });
    expect(ui).not.toHaveProperty("description_redacted");
    // From a session that hasn't shown them the link: one that has is tainted (below).
    const r = await service("sam").proposeEdit({ id: "rb-rotation-notes", frontmatter: { description: "Just notes." }, reason: "r" });
    expect(gh.file("knowledge/runbooks/rotation-notes.md", r.branch)).toContain("description: Just notes.\n");
  });

  it("taints the session with a team page the description links to, as a link in the body does", async () => {
    // Codex branch review: the description shows the linked page's path, so a session that saw
    // it must not write into a page with a wider audience.
    const s = service("sam");
    await s.uiPage({ id: "rb-rotation-notes" });
    expect(await failure(s.proposeEdit({ id: "rb-deploy-prod", frontmatter: { status: "draft" }, reason: "r" }))).toEqual({
      code: "forbidden",
      message: "this session read pages restricted to @acme/security; propose_edit can only target pages with the same audience (this page is `internal`)",
    });
    expect(gh.createdBranches.size).toBe(0);
  });

  it.each(["rb-rotation-html", "rb-rotation-url"])("taints the session from %s's description, whatever form names the team page (Codex branch review, round 2)", async (id) => {
    // Redacted for alice, so the redaction reads this form as naming the hidden page...
    expect(await service("alice").uiPage({ id })).toMatchObject({ description_redacted: true });
    // ...and sam, who sees it, is tainted by it.
    const s = service("sam");
    await s.uiPage({ id });
    expect(await failure(s.proposeEdit({ id: "rb-deploy-prod", frontmatter: { status: "draft" }, reason: "r" }))).toMatchObject({ code: "forbidden" });
    expect(gh.createdBranches.size).toBe(0);
  });

  it("says a description was redacted even when nothing of it is left to show", async () => {
    const ui = await service("alice").uiPage({ id: "rb-rotation-ref" });
    expect(ui).toMatchObject({ description: "", description_redacted: true });
    expect(await failure(service("alice").proposeEdit({ id: "rb-rotation-ref", frontmatter: { description: "Now." }, reason: "r" }))).toMatchObject({
      message: "this page's description links to a page you can't see, so it can't be replaced from your view",
    });
  });

  it("checks the description on the default branch, not the checkout's", async () => {
    const path = "knowledge/runbooks/plain.md";
    // Upstream gave the page a description that links to the hidden page; alice's copy has none.
    gh.push("main", path, gh.file(path)!.replace("review_every: 90d", "review_every: 90d\ndescription: \"[x](../security/rotate-db-credentials.md)\""));
    expect((await failure(service("alice").proposeEdit({ id: "rb-plain", frontmatter: { description: "Mine." }, reason: "r" }))).message).toBe(
      "this page's description links to a page you can't see, so it can't be replaced from your view",
    );
  });
});

describe("ui_page's body", () => {
  // The pages a body's links named came from the Markdown link collectors only, so one that
  // named a team's page by an HTML anchor or an absolute URL showed it and tainted nothing
  // (found by the frontmatter form's reviews).
  const tainted = (teams: string) => ({
    code: "forbidden",
    message: `this session read pages restricted to ${teams}; propose_edit can only target pages with the same audience (this page is \`internal\`)`,
  });

  it.each(["rb-body-md", "rb-body-html", "rb-body-url"])("taints the session from %s, whatever form names the team page", async (id) => {
    // Redacted for alice, so the redaction reads this form as naming the hidden page...
    const forAlice = (await service("alice").uiPage({ id })).content;
    expect(forAlice).toContain("[restricted page]");
    expect(forAlice).not.toContain("rotate-db-credentials");
    // ...and sam, who is shown it, is tainted by it.
    const s = service("sam");
    expect((await s.uiPage({ id })).content).toContain("rotate-db-credentials.md");
    expect(await failure(s.proposeEdit({ id: "rb-deploy-prod", frontmatter: { status: "draft" }, reason: "r" }))).toEqual(tainted("@acme/security"));
    expect(gh.createdBranches.size).toBe(0);
  });

  it("taints with only the teams whose pages it names", async () => {
    const s = service("pat");
    await s.uiPage({ id: "rb-body-url" });
    expect(await failure(s.proposeEdit({ id: "rb-deploy-prod", frontmatter: { status: "draft" }, reason: "r" }))).toEqual(tainted("@acme/security"));
  });

  it("leaves a session that opened a page naming no team's page untainted", async () => {
    const s = service("pat");
    await s.uiPage({ id: "rb-plain" });
    await s.uiPage({ id: "rb-deploy-prod" });
    const r = await s.proposeEdit({ id: "rb-deploy-prod", frontmatter: { status: "draft" }, reason: "r" });
    expect(gh.file(DEPLOY, r.branch)).toContain("status: draft");
  });
});

describe("ui_page's description", () => {
  it("is the page's own, or null without one", async () => {
    const s = service("alice");
    expect(await s.uiPage({ id: "rb-deploy-prod" })).toMatchObject({ description: "Ship a service to production with Shipyard and an Argo canary." });
    expect((await s.uiPage({ id: "rb-deploy-prod" })) as object).not.toHaveProperty("description_redacted");
    expect(await s.uiPage({ id: "rb-plain" })).toMatchObject({ description: null });
  });

  it("isn't in read, whose output stays as it was", async () => {
    const page = await service("alice").read({ id: "rb-deploy-prod" });
    expect(Object.keys(page).sort()).toEqual(
      ["acl", "applies_to", "citable", "content", "due", "flags", "id", "last_verified", "owner_team", "path", "review_every", "sla_state", "status", "supersedes", "title", "type"].sort(),
    );
  });
});

/** A small seeded generator (mulberry32), so a failure prints a case that can be replayed. */
function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe("propose_edit with frontmatter, property", () => {
  // Through the real service and the fake GitHub: the PR's file holds the fields as given, every
  // other key and line as the default branch has them, and the body. About 1 s here.
  it("sets exactly the fields given on the PR branch (200 cases)", { timeout: 30_000 }, async () => {
    const r = rng(20261127);
    const pick = <T,>(xs: readonly T[]) => xs[Math.floor(r() * xs.length)]!;
    const s = service("alice");
    const PAGES: [string, string][] = [
      ["rb-deploy-prod", DEPLOY],
      ["rb-plain", "knowledge/runbooks/plain.md"],
      ["rb-old-rotation", "knowledge/runbooks/old-rotation.md"],
      ["index", INDEX],
    ];
    const TITLES = ["Deploy: prod", "yes", "2026-01-01", "it's", "#1 runbook", "a, b", "Plain"];
    const core = (t: string) => parseYaml(t.slice(4, t.indexOf("\n---\n")), { schema: "core" }) as Record<string, unknown>;
    for (let i = 0; i < 200; i++) {
      const [id, path] = pick(PAGES);
      const change: FieldChanges = {};
      for (const k of EDITABLE_FIELDS) {
        if (r() < 0.5) continue;
        if (k === "title") change.title = pick(TITLES);
        if (k === "type") change.type = pick(["runbook", "guide", "policy"]);
        if (k === "status") change.status = pick(["draft", "deprecated"]);
        if (k === "review_every") change.review_every = `${1 + Math.floor(r() * 99)}${pick(["d", "w", "m", "y"])}`;
        if (k === "description") change.description = r() < 0.3 ? null : pick(TITLES);
      }
      if (!Object.keys(change).length) change.review_every = "7d";
      const main = gh.file(path)!;
      const result = await s.proposeEdit({ id, frontmatter: change, reason: `case ${i}` }).catch((e: Error) => e);
      if (result instanceof Error) {
        expect(result.message, `case ${i}: ${JSON.stringify(change)}`).toBe("the change is empty");
        continue;
      }
      const branch = gh.file(path, result.branch)!;
      const ctx = `case ${i}: ${id} ${JSON.stringify(change)}`;
      expect(branch.slice(branch.indexOf("\n---\n")), ctx).toBe(main.slice(main.indexOf("\n---\n")));
      const before = core(main);
      const after = core(branch);
      for (const [k, v] of Object.entries(change)) expect(after[k], ctx).toBe(v === null ? undefined : v);
      for (const k of Object.keys(before)) if (!(k in change)) expect(after[k], ctx).toEqual(before[k]);
      // Every line of the default branch's frontmatter that isn't a changed field's stays, in order.
      const lines = (t: string) => t.slice(0, t.indexOf("\n---\n")).split("\n");
      const keep = (t: string) => lines(t).filter((l) => !Object.keys(change).some((k) => l.startsWith(`${k}:`)));
      expect(keep(branch), ctx).toEqual(keep(main));
      // And a changed line keeps the comment it had (rb-plain's status has one).
      for (const k of Object.keys(change)) {
        const comment = /\s+#[^"']*$/.exec(lines(main).find((l) => l.startsWith(`${k}:`)) ?? "")?.[0];
        const now = lines(branch).find((l) => l.startsWith(`${k}:`));
        if (comment && now) expect(now.endsWith(comment), ctx).toBe(true);
      }
    }
  });
});
