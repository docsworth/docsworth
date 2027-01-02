import { applyFormat, detailsOf, EditRefused, fieldChanges, type FormatOp, linkMarkdown, movedOn, newPagePath, PLACEHOLDER_CHANGED, proposeChange, proposePage, relativeLink } from "@docsworth/ui/edit";
import { copyOf, type DraftInput, type PageSources } from "@docsworth/ui";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { loadConfig } from "../../../src/core/config.js";
import { lintRepo } from "../../../src/core/lint.js";
import { loadRepo } from "../../../src/core/repo.js";
import { GitHubClient } from "../../../src/core/github.js";
import { IdentityProvider } from "../../../src/core/identity.js";
import { KnowledgeService } from "../../../src/core/service.js";
import { FakeGitHub } from "../../../test/fake-github.js";
import { FakeSourceRepos } from "../../../test/fake-source-repos.js";
import { acmeOnGitHub, NOW } from "../../../test/helpers.js";
import { namedIn, readFile, sourceLine } from "../../ui/src/source-files.js";

/** The branch of a write that must have opened a PR (GitHub mode): in local mode a write has none. */
function branchOf(answer: { branch?: string }): string {
  if (typeof answer.branch !== "string") throw new Error(`expected a pull request, got ${JSON.stringify(answer)}`);
  return answer.branch;
}

// The web editor's write path against core's real service and write flow, with GitHub faked at
// the HTTP boundary (as test/github-write.test.ts does): the page as ui_page shows it, the
// person's change, the edits the app computes, and the file the PR branch ends up with.

const DEPLOY = "knowledge/runbooks/deploy-production.md";
const PAYMENTS = "knowledge/services/payments/index.md";

// Pages this file adds to its temporary checkout (never to examples/acme), before the fake
// GitHub seeds its main branch from it.
const FIXTURES: Record<string, string> = {
  "knowledge/runbooks/crlf-page.md": [
    "---",
    "title: A CRLF page",
    "id: rb-crlf",
    "type: runbook",
    "status: canonical",
    "owner_team: platform",
    "last_verified: 2026-10-20",
    "review_every: 90d",
    "---",
    "# A CRLF page",
    "",
    "1. First step.",
    "2. Second step.",
    "3. Third step.",
    "",
  ].join("\r\n"),
  "knowledge/runbooks/restart-workers.md": [
    "---",
    "title: Restart the workers",
    "id: rb-restart-workers",
    "type: runbook",
    "status: canonical",
    "owner_team: platform",
    "last_verified: 2026-10-20",
    "review_every: 90d",
    "description: Restart the worker pool.",
    "---",
    "# Restart the workers",
    "",
    "Restart the worker pool.",
    "",
    "Then check the queue drains.",
    "",
  ].join("\n"),
  // A reference definition to a page alice can't see, used nowhere: `read` shows an empty line.
  "knowledge/runbooks/vault-notes.md": [
    "---",
    "title: Vault notes",
    "id: rb-vault-notes",
    "type: runbook",
    "status: canonical",
    "owner_team: platform",
    "last_verified: 2026-10-20",
    "review_every: 90d",
    "---",
    "# Vault notes",
    "",
    "See the vault notes.",
    "",
    "[vault]: ../security/rotate-db-credentials.md",
    "",
    "Last line.",
    "",
  ].join("\n"),
  // The toolbar's targets: repeated lines, blank lines, a box, a table, and no final newline.
  "knowledge/runbooks/format-target.md": [
    "---",
    "title: Format target",
    "id: rb-format-target",
    "type: runbook",
    "status: canonical",
    "owner_team: platform",
    "last_verified: 2026-10-20",
    "review_every: 90d",
    "---",
    "# Format target",
    "",
    "Step.",
    "",
    "Step.",
    "",
    ":::note",
    "",
    "Step.",
    "",
    ":::",
    "",
    "| A | B |",
    "| --- | --- |",
    "| 1 | 2 |",
    "",
    "last line, no newline",
  ].join("\n"),
  // A body line equal to a frontmatter line.
  "knowledge/runbooks/review-config.md": [
    "---",
    "title: Review config",
    "id: rb-review-config",
    "type: runbook",
    "status: canonical",
    "owner_team: platform",
    "last_verified: 2026-10-20",
    "review_every: 90d",
    "---",
    "# Review config",
    "",
    "Set this in the page:",
    "",
    "review_every: 90d",
    "",
    "Done.",
    "",
  ].join("\n"),
};

let acme: ReturnType<typeof acmeOnGitHub>;
let gh: FakeGitHub;
beforeEach(() => {
  acme = acmeOnGitHub();
  for (const [path, text] of Object.entries(FIXTURES)) writeFileSync(join(acme.root, path), text);
  gh = new FakeGitHub("acme/knowledge", "acme", { alice: { login: "alice", teams: ["platform"], push: true } }, acme.root);
});
afterEach(() => {
  acme.cleanup();
  // No test here may ever write to the default branch.
  expect(gh.violations).toEqual([]);
});

const alice = () => new KnowledgeService(acme.root, new IdentityProvider(loadConfig(acme.root), new GitHubClient("alice", { fetch: gh.fetch })), () => NOW);

/** Opens `id` in the editor as alice, changes it with `edit`, and proposes it as the app does. */
async function propose(id: string, edit: (content: string) => string) {
  const svc = alice();
  const page = await svc.uiPage({ id });
  const sent: unknown[] = [];
  const pr = await proposeChange(page.content, edit(page.content), (change) => {
    sent.push(change);
    return svc.proposeEdit({ id, ...change, reason: "an edit in the web app" });
  });
  return { page, pr, sent };
}

/** The indexes of the lines that differ between two texts of the same line count. */
function changedLines(a: string, b: string): number[] {
  const x = a.split("\n");
  const y = b.split("\n");
  expect(y).toHaveLength(x.length);
  return x.flatMap((l, i) => (l === y[i] ? [] : [i]));
}

describe("the web editor's edits through the real write path", () => {
  it("changes exactly the line that was edited, on a new branch, and leaves main as it was", async () => {
    const before = gh.file(DEPLOY)!;
    const { pr, sent } = await propose("rb-deploy-prod", (t) => t.replace("for at least 30 minutes", "for at least 45 minutes"));
    expect(sent).toEqual([{ edits: [{ old: "\n1. Confirm the commit is green on CI and has passed staging for at least 30 minutes.\n", new: "\n1. Confirm the commit is green on CI and has passed staging for at least 45 minutes.\n" }] }]);
    const after = gh.file(DEPLOY, pr.branch)!;
    expect(changedLines(before, after)).toHaveLength(1);
    expect(after).toBe(before.replace("for at least 30 minutes", "for at least 45 minutes"));
    expect(gh.file(DEPLOY)).toBe(before);
  });

  it("keeps a CRLF page's line endings: ui_page shows its exact body, and only the edited line changes", async () => {
    const path = "knowledge/runbooks/crlf-page.md";
    const before = gh.file(path)!;
    const svc = alice();
    const page = await svc.uiPage({ id: "rb-crlf" });
    expect(page.content).toBe(before.slice(before.indexOf("# A CRLF page")));
    // An editor gives "\n" line endings.
    const edited = page.content.replace(/\r\n/g, "\n").replace("2. Second step.", "2. The second step.");
    const pr = await proposeChange(page.content, edited, (change) => svc.proposeEdit({ id: "rb-crlf", ...change, reason: "r" }));
    expect(gh.file(path, pr.branch)).toBe(before.replace("2. Second step.", "2. The second step."));
  });

  it("on a page that shows a hidden link as [restricted page], edits elsewhere and keeps the real link", async () => {
    const { page, pr } = await propose("svc-payments", (t) => t.replace("under 400 ms", "under 350 ms"));
    expect(page.content).toContain("- The [restricted page] for every balance change.");
    const after = gh.file(PAYMENTS, pr.branch)!;
    expect(after).toContain("under 350 ms");
    expect(after).toContain("- The [Ledger](../ledger/index.md) for every balance change.");
    expect(after).not.toContain("[restricted page]");
  });

  it("refuses a change to the line holding [restricted page] before anything is sent", async () => {
    const run = propose("svc-payments", (t) => t.replace("for every balance change", "for every balance update"));
    await expect(run).rejects.toBeInstanceOf(EditRefused);
    await expect(run).rejects.toThrow(PLACEHOLDER_CHANGED);
    expect(gh.requests.filter((q) => q.method !== "GET")).toEqual([]);
    expect(gh.createdBranches.size).toBe(0);
  });

  it("keeps a change made upstream to another line since the page was loaded", async () => {
    const svc = alice();
    const page = await svc.uiPage({ id: "rb-deploy-prod" });
    // Someone merges a change to a different line on main after the editor opened.
    const upstream = gh.file(DEPLOY)!.replace("# Deploy to production", "# Deploy to production (v2)");
    gh.push("main", DEPLOY, upstream);
    const pr = await proposeChange(page.content, page.content.replace("for at least 30 minutes", "for at least 45 minutes"), (change) =>
      svc.proposeEdit({ id: "rb-deploy-prod", ...change, reason: "r" }),
    );
    expect(gh.file(DEPLOY, pr.branch)).toBe(upstream.replace("for at least 30 minutes", "for at least 45 minutes"));
  });

  it("refuses, rather than reverts, a change to a line that changed upstream, and opens no branch", async () => {
    const svc = alice();
    const page = await svc.uiPage({ id: "rb-deploy-prod" });
    gh.push("main", DEPLOY, gh.file(DEPLOY)!.replace("for at least 30 minutes", "for at least 20 minutes"));
    const run = proposeChange(page.content, page.content.replace("for at least 30 minutes", "for at least 45 minutes"), (change) =>
      svc.proposeEdit({ id: "rb-deploy-prod", ...change, reason: "r" }),
    );
    await expect(run).rejects.toMatchObject({ code: "invalid", message: "edit 1: `old` text not found in the current page" });
    expect(gh.createdBranches.size).toBe(0);
  });

  it("edits a body line that repeats the description, and leaves the frontmatter alone", async () => {
    const path = "knowledge/runbooks/restart-workers.md";
    const before = gh.file(path)!;
    const { pr, sent } = await propose("rb-restart-workers", (t) => t.replace("Restart the worker pool.", "Restart the whole worker pool."));
    // At the first try: anchored to whole lines, the body line doesn't match `description: …`.
    expect(sent).toHaveLength(1);
    const after = gh.file(path, pr.branch)!;
    expect(after).toContain("description: Restart the worker pool.\n");
    expect(after).toBe(before.replace("\nRestart the worker pool.\n", "\nRestart the whole worker pool.\n"));
  });

  it("refuses an edit next to a hidden reference definition (an empty line to the reader), and takes one elsewhere", async () => {
    const path = "knowledge/runbooks/vault-notes.md";
    const svc = alice();
    const page = await svc.uiPage({ id: "rb-vault-notes" });
    expect(page.content).not.toContain("rotate-db-credentials");
    expect(page.content).toContain("See the vault notes.\n\n\n\nLast line.");
    // Removing the blank lines between them takes in the line the reader sees as empty.
    const near = proposeChange(page.content, page.content.replace("See the vault notes.\n\n\n\nLast line.", "See the vault notes.\nLast line."), (change) =>
      svc.proposeEdit({ id: "rb-vault-notes", ...change, reason: "r" }),
    );
    await expect(near).rejects.toMatchObject({ code: "invalid", message: expect.stringContaining("not found in the current page") });
    expect(gh.createdBranches.size).toBe(0);
    const pr = await proposeChange(page.content, page.content.replace("Last line.", "Final line."), (change) => svc.proposeEdit({ id: "rb-vault-notes", ...change, reason: "r" }));
    expect(gh.file(path, pr.branch)).toBe(gh.file(path)!.replace("Last line.", "Final line."));
  });

  it("anchors an edit to a body line equal to a frontmatter line on a line the frontmatter can't have", async () => {
    const path = "knowledge/runbooks/review-config.md";
    const before = gh.file(path)!;
    const { pr, sent } = await propose("rb-review-config", (t) => t.replace("review_every: 90d", "review_every: 30d"));
    expect(sent).toHaveLength(1);
    expect(gh.file(path, pr.branch)).toBe(before.replace("\n\nreview_every: 90d\n", "\n\nreview_every: 30d\n"));
    expect(gh.file(path, pr.branch)).toContain("\nreview_every: 90d\n---\n");
  });

  it("refuses that edit, and leaves the frontmatter alone, when the body's copy changed upstream", async () => {
    const path = "knowledge/runbooks/review-config.md";
    const svc = alice();
    const page = await svc.uiPage({ id: "rb-review-config" });
    // Main's body line moved on; only the frontmatter still says 90d.
    gh.push("main", path, gh.file(path)!.replace("\n\nreview_every: 90d\n", "\n\nreview_every: 60d\n"));
    const run = proposeChange(page.content, page.content.replace("review_every: 90d", "review_every: 30d"), (change) => svc.proposeEdit({ id: "rb-review-config", ...change, reason: "r" }));
    await expect(run).rejects.toMatchObject({ code: "invalid", message: expect.stringContaining("not found in the current page") });
    expect(gh.createdBranches.size).toBe(0);
  });

  it("retries with more context when upstream made the edited text occur twice", async () => {
    const path = "knowledge/runbooks/restart-workers.md";
    const svc = alice();
    const page = await svc.uiPage({ id: "rb-restart-workers" });
    const upstream = gh.file(path)!.replace("Then check the queue drains.\n", "Then check the queue drains.\n\nThen check the queue drains.\n");
    gh.push("main", path, upstream);
    const sent: unknown[] = [];
    const pr = await proposeChange(page.content, page.content.replace("Restart the worker pool.\n\nThen", "Restart the worker pool now.\n\nThen"), (change) => {
      sent.push(change);
      return svc.proposeEdit({ id: "rb-restart-workers", ...change, reason: "r" });
    });
    expect(sent).toHaveLength(1);
    expect(gh.file(path, pr.branch)).toBe(upstream.replace("Restart the worker pool.\n\nThen", "Restart the worker pool now.\n\nThen"));
    // An edit of the line upstream duplicated: it matches twice on main, so it's sent again with
    // more context, here twice, until its old text is unique there.
    const sent2: { edits: { old: string }[] }[] = [];
    const pr2 = await proposeChange(page.content, page.content.replace("Then check the queue drains.", "Then check that the queue drains."), (change) => {
      sent2.push(change as { edits: { old: string }[] });
      return svc.proposeEdit({ id: "rb-restart-workers", ...change, reason: "r" });
    });
    expect(sent2.map((c) => c.edits[0]!.old)).toEqual([
      "\nThen check the queue drains.\n",
      "\n\nThen check the queue drains.\n",
      "\nRestart the worker pool.\n\nThen check the queue drains.\n",
    ]);
    expect(gh.file(path, pr2.branch)).toBe(upstream.replace("pool.\n\nThen check the queue drains.", "pool.\n\nThen check that the queue drains."));
  });
});

/** A repo page as ui_page shows it, for the details form: a mirrored page has none. */
async function repoPage(svc: KnowledgeService, id: string) {
  const page = await svc.uiPage({ id });
  if ("source" in page) throw new Error(`${id} is mirrored`);
  return page;
}

describe("a change the page has moved on from", () => {
  const refusal = (run: Promise<unknown>) => run.then(() => expect.fail("it went through"), (err: unknown) => err);

  it("is known by the server's own words for it, and by no other refusal", async () => {
    const id = "rb-deploy-prod";
    const page = await alice().uiPage({ id });
    const main = gh.file(DEPLOY)!;
    const edit = (old: string, now: string) => alice().proposeEdit({ id, edits: [{ old, new: now }], reason: "r" });
    // Not there, there twice, there already.
    expect(movedOn(await refusal(edit("nowhere in it", "x")))).toBe(true);
    expect(movedOn(await refusal(edit("the", "x")))).toBe(true);
    expect(movedOn(await refusal(alice().proposeEdit({ id, frontmatter: { title: page.title }, reason: "r" })))).toBe(true);
    // Another audience there than the checkout says, for an edit and for a move.
    gh.push("main", DEPLOY, main.replace("owner_team: platform\n", "owner_team: platform\nacl: platform\n"));
    expect(movedOn(await refusal(edit("Production deploys go", "Deploys go")))).toBe(true);
    expect(movedOn(await refusal(alice().proposeEdit({ id, move_to: "runbooks/ship.md", reason: "r" })))).toBe(true);
    gh.push("main", DEPLOY, main);
    // A file attached for where the page was.
    const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64").toString("base64");
    const attach = (link: string) => alice().proposeEdit({ id, edits: [{ old: "Production deploys go", new: `${link} Production deploys go` }], attachments: [{ name: "a.png", data: png }], reason: "r" });
    expect(movedOn(await refusal(attach("![a](old-name.assets/a.png)")))).toBe(true);
    // What the person can put right themselves isn't it, nor is a page that isn't there.
    expect(movedOn(await refusal(alice().proposeEdit({ id, move_to: "runbooks/rollback-deploy.md", reason: "r" })))).toBe(false);
    expect(movedOn(await refusal(alice().proposeEdit({ id: "rb-nowhere", append: "x", reason: "r" })))).toBe(false);
  });
});

describe("the web editor's details through the real write path", () => {
  it("names a file by its pasted address: the PR has it at the commit of the page's verified day, and the page then says it wasn't checked", async () => {
    vi.useFakeTimers({ now: NOW, toFake: ["Date"] }); // GitHub's record of a branch goes back a year from the real day
    onTestFinished(() => void vi.useRealTimers());
    const fake = new FakeSourceRepos();
    fake.add("acme/infra", { id: 11 });
    const then = fake.commit("acme/infra", { "docs/deploy.sh": "1" }, undefined, { at: "2026-10-10T10:00:00Z" });
    fake.commit("acme/infra", { "docs/deploy.sh": "2" }, undefined, { at: "2026-10-25T10:00:00Z" });
    gh.sources = fake;
    const svc = alice();
    const page = await svc.uiPage({ id: "rb-deploy-prod" });
    const read = readFile("https://github.com/acme/infra/blob/main/docs/deploy.sh");
    if ("why" in read) throw new Error(read.why);
    const { file } = read;
    const pr = await proposePage(page.content, page.content, { sources: { add: [file] } }, (change) => svc.proposeEdit({ id: "rb-deploy-prod", ...change, reason: "It runs it." }));
    const after = gh.file(DEPLOY, branchOf(pr))!;
    expect(after).toContain(`\nsources:\n  - repo: acme/infra\n    path: docs/deploy.sh\n    commit: ${then}\n---\n`);
    // Merged: what ui_sources answers, as the page's line reads it. No git here to say whether it was checked against it, but that it changed is known.
    writeFileSync(join(acme.root, DEPLOY), after);
    gh.push("main", DEPLOY, after);
    const shown = (await alice().uiSources({ id: "rb-deploy-prod" })) as PageSources;
    expect(namedIn(shown)).toEqual([expect.objectContaining({ ...file, state: "changed", checked: null, day: "2026-10-10" })]);
    expect(sourceLine(namedIn(shown))).toEqual(["Describes ", { path: "docs/deploy.sh" }, ", which changed since the version this page names"]);
  });

  it("sends a text change and a field change as one propose_edit, and the PR holds both", async () => {
    const svc = alice();
    const page = await repoPage(svc, "rb-deploy-prod");
    const loaded = detailsOf(page);
    const main = gh.file(DEPLOY)!;
    const calls: unknown[] = [];
    const pr = await proposePage(page.content, page.content.replace("for at least 30 minutes", "for at least 45 minutes"), fieldChanges(loaded, { ...loaded, review_every: "30d" }), (p) => {
      calls.push(p);
      return svc.proposeEdit({ id: "rb-deploy-prod", ...p, reason: "r" });
    });
    expect(calls).toHaveLength(1);
    expect(gh.pulls).toHaveLength(1);
    expect(gh.file(DEPLOY, pr.branch)).toBe(main.replace("for at least 30 minutes", "for at least 45 minutes").replace("review_every: 90d", "review_every: 30d"));
  });

  it("keeps a field someone changed upstream since the page was loaded, when this one didn't touch it", async () => {
    const svc = alice();
    const page = await repoPage(svc, "rb-deploy-prod");
    const loaded = detailsOf(page);
    const upstream = gh.file(DEPLOY)!.replace("title: Deploy to production", "title: Deploying to production").replace("review_every: 90d", "review_every: 60d");
    gh.push("main", DEPLOY, upstream);
    // The person retires the page; the title and cadence they saw are the old ones.
    const pr = await proposePage(page.content, page.content, fieldChanges(loaded, { ...loaded, status: "deprecated" }), (p) => svc.proposeEdit({ id: "rb-deploy-prod", ...p, reason: "r" }));
    expect(gh.file(DEPLOY, pr.branch)).toBe(upstream.replace("status: canonical", "status: deprecated"));
    expect(gh.pulls[0]?.title).toBe("Retire: Deploy to production");
  });
});

describe("the toolbar's formatting through the real write path", () => {
  const OPS: FormatOp[] = ["bold", "italic", "code", "heading", "list", "checklist", "link", "table", "admonition"];
  const PATH = "knowledge/runbooks/format-target.md";

  /** Where to format, in the page as ui_page shows it: a selection by text and occurrence, or a cursor. */
  function places(content: string): { name: string; from: number; to: number }[] {
    const nth = (text: string, n: number) => {
      let at = -1;
      for (let i = 0; i <= n; i++) at = content.indexOf(text, at + 1);
      expect(at).toBeGreaterThanOrEqual(0);
      return at;
    };
    const step2 = nth("Step.", 1);
    const boxed = nth("Step.", 2);
    const row = nth("| 1 | 2 |", 0);
    const last = nth("last line", 0);
    const blank = nth("\n\nStep.", 0) + 1;
    return [
      { name: "the page's start", from: 0, to: 0 },
      { name: "a line that repeats", from: step2, to: step2 + 4 },
      { name: "a line in a box", from: boxed, to: boxed + 5 },
      { name: "a blank line", from: blank, to: blank },
      { name: "a table row", from: row, to: row + 9 },
      { name: "the last line, with no newline", from: last, to: content.length },
      { name: "the very end", from: content.length, to: content.length },
    ];
  }

  it("each format, anywhere, reaches the PR exactly as the editor shows it", async () => {
    const svc = alice();
    const page = await svc.uiPage({ id: "rb-format-target" });
    const main = gh.file(PATH)!;
    const frontmatter = main.slice(0, main.length - page.content.length);
    expect(frontmatter + page.content).toBe(main);
    const failures: string[] = [];
    let sent = 0;
    for (const op of OPS)
      for (const place of places(page.content)) {
        const edited = applyFormat(op, page.content, place).text;
        // A heading on the title line is left alone (format.test.ts).
        if (edited === page.content) continue;
        sent++;
        try {
          const pr = await proposeChange(page.content, edited, (change) => svc.proposeEdit({ id: "rb-format-target", ...change, reason: `${op} at ${place.name}` }));
          if (gh.file(PATH, pr.branch) !== frontmatter + edited) failures.push(`${op} at ${place.name}: the PR's file differs`);
        } catch (err) {
          failures.push(`${op} at ${place.name}: ${(err as Error).message}`);
        }
      }
    expect(failures).toEqual([]);
    expect(sent).toBe(OPS.length * 7 - 1);
    expect(gh.file(PATH)).toBe(main);
  }, 30_000);
});

describe("links to pages through the real write path", () => {
  /** The page as it would be on main once its PR merges: written into the checkout, then read again. */
  function merged(path: string, branch: string) {
    const file = gh.file(path, branch)!;
    mkdirSync(dirname(join(acme.root, path)), { recursive: true });
    writeFileSync(join(acme.root, path), file);
    return loadRepo(acme.root);
  }

  it("a link `[[` writes in an edit resolves for lint and for ui_page, and only the link is added", async () => {
    const svc = alice();
    const page = await repoPage(svc, "rb-restart-workers");
    const { pages } = await svc.uiLinkTargets({ id: "rb-restart-workers" });
    const target = pages.find((p) => p.id === "rb-deploy-prod")!;
    const link = linkMarkdown(target.title, relativeLink(page.path, target.path)!, target.path);
    expect(link).toBe("[Deploy to production](./deploy-production.md)");
    const edited = page.content.replace("Then check the queue drains.", `Then check the queue drains, as in ${link}.`);
    const pr = await proposeChange(page.content, edited, (change) => svc.proposeEdit({ id: page.id, ...change, reason: "r" }));
    const repo = merged(page.path, branchOf(pr));
    expect(lintRepo(repo, NOW).diagnostics.filter((d) => d.path === page.path)).toEqual([]);
    expect((await alice().uiPage({ id: page.id })).links).toEqual({ [target.path]: "rb-deploy-prod" });
  });

  /** What the web app does for a copy: the page as this session is shown it, changed by `edit`, its links written for its place. */
  async function copied(svc: KnowledgeService, id: string, edit: Partial<DraftInput> = {}) {
    const page = await repoPage(svc, id);
    const input = { ...copyOf(page as Parameters<typeof copyOf>[0], "knowledge"), reason: "another region", ...edit } as DraftInput;
    const { body } = await svc.uiCopyLinks({ path: page.path, type: input.type, dir: input.dir, body: input.body });
    return svc.draftPage({ ...input, body });
  }

  it("a copy is a new draft: its own id and dates, the page's links read from its folder, and nothing carried that says it was checked", async () => {
    const source = join(acme.root, DEPLOY);
    const text = readFileSync(source, "utf8");
    writeFileSync(source, text.replace("owner_team: platform\n", `owner_team: platform\nsources:\n  - { repo: acme/deploys, path: canary.yaml, commit: ${"a".repeat(40)} }\n`));
    const at = Object.keys((await alice().uiPage({ id: "rb-deploy-prod" })).links).sort();
    expect(at.length).toBeGreaterThan(0);
    // The second is numbered past the first, whose PR is still open.
    for (const [dir, name] of [["runbooks", "copy-of-deploy-to-production"], ["runbooks/eu", "copy-of-deploy-to-production-2"]] as const) {
      const d = await copied(alice(), "rb-deploy-prod", { dir });
      expect([d.id, d.path]).toEqual([`rb-${name}`, `knowledge/${dir}/${name}.md`]);
      const repo = merged(d.path, branchOf(d));
      expect(lintRepo(repo, NOW).diagnostics.filter((x) => x.path === d.path), dir).toEqual([]);
      const copy = repo.byId.get(d.id)!;
      expect(copy).toMatchObject({ title: "Copy of Deploy to production", status: "draft", owner_team: "platform", last_verified: "2026-11-02", review_every: "90d" });
      for (const k of ["applies_to", "supersedes", "sources"]) expect(gh.file(d.path, branchOf(d)), k).not.toContain(`${k}:`);
      // Every page the source links, and no other.
      expect(Object.keys((await alice().uiPage({ id: d.id })).links).sort(), dir).toEqual(at);
      rmSync(join(acme.root, d.path));
    }
  });

  it("a copy of a team's page can't be made for more readers than it has, and nothing reaches GitHub", async () => {
    gh = new FakeGitHub("acme/knowledge", "acme", { alice: { login: "alice", teams: ["platform", "security"], push: true } }, acme.root);
    const SECRET = "rb-rotate-db-creds";
    const refs = [...gh.branches.keys()];
    for (const acl of ["internal", "platform"]) {
      const e = await copied(alice(), SECRET, { acl }).then(() => null, (x: unknown) => x);
      expect(e, acl).toMatchObject({ code: "forbidden", message: expect.stringContaining("this session read pages restricted to @acme/security") });
    }
    expect([...gh.branches.keys()]).toEqual(refs);
    // For the team itself it can.
    const d = await copied(alice(), SECRET);
    expect(gh.file(d.path, branchOf(d))).toContain("acl: security\n");
    // And one who can't see the page is told what they are of a page that never was.
    gh = new FakeGitHub("acme/knowledge", "acme", { alice: { login: "alice", teams: ["platform"], push: true } }, acme.root);
    const [hidden, unknown] = await Promise.all([SECRET, "rb-no-such-page"].map((id) => copied(alice(), id).then(() => null, (x: unknown) => x as { code: string; message: string })));
    expect([hidden!.code, hidden!.message.replace(SECRET, "X")]).toEqual([unknown!.code, unknown!.message.replace("rb-no-such-page", "X")]);
  });

  // Where each type lands, and who owns it there (acme's CODEOWNERS).
  const OWNERS = { runbook: "platform", service: "payments", guide: "devex", policy: "devex" } as const;

  it("a link Capture writes, relative to where draft_page puts the page, resolves there: each type, with and without a directory", async () => {
    gh = new FakeGitHub("acme/knowledge", "acme", { alice: { login: "alice", teams: ["platform", "payments", "devex"], push: true } }, acme.root);
    for (const type of ["runbook", "service", "guide", "policy"] as const)
      for (const dir of [undefined, "onboarding", "knowledge/onboarding"]) {
        const from = newPagePath("knowledge", type, dir);
        const body = `See ${linkMarkdown("Deploy to production", relativeLink(from, DEPLOY)!, DEPLOY)}.\n`;
        const d = await alice().draftPage({ type, title: `Linked ${type} ${dir ?? "default"}`, owner_team: dir ? "devex" : OWNERS[type], ...(dir ? { dir } : {}), body, reason: "r" });
        const where = `${type} in ${dir ?? "its directory"} (${d.path})`;
        // As deep as newPagePath said, in the same directory (a service's own folder is named for it).
        expect(d.path.split("/").length, where).toBe(from.split("/").length);
        const parent = type === "service" && !dir ? (p: string) => dirname(dirname(p)) : dirname;
        expect(parent(d.path), where).toBe(parent(from));
        const repo = merged(d.path, branchOf(d));
        expect(lintRepo(repo, NOW).diagnostics.filter((x) => x.path === d.path), where).toEqual([]);
        expect((await alice().uiPage({ id: d.id })).links, where).toEqual({ [DEPLOY]: "rb-deploy-prod" });
      }
  });
});
