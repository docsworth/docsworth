import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadConfig } from "../src/core/config.js";
import { GitHubClient } from "../src/core/github.js";
import { IdentityProvider } from "../src/core/identity.js";
import { forgetPrFiles, KnowledgeService } from "../src/core/service.js";
import { rewriteFrontmatter } from "../src/core/verify-pages.js";
import { applyEdits, commitFiles, gitBlobSha } from "../src/core/writes.js";
import { FakeGitHub } from "./fake-github.js";
import { acmeOnGitHub, asPr, NOW, overHttp, readAndVerify } from "./helpers.js";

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
      viewer: { login: "viewer", teams: ["platform"], push: false },
    },
    acme.root,
  );
});
afterEach(() => {
  acme.cleanup();
  // R13: no test in this file may ever produce a default-branch write.
  expect(gh.violations).toEqual([]);
});

const service = (token: string) =>
  new KnowledgeService(acme.root, new IdentityProvider(loadConfig(acme.root), new GitHubClient(token, { fetch: gh.fetch })), () => NOW);
const DEPLOY = "knowledge/runbooks/deploy-production.md";

describe("propose_edit: R13 PR-only writes", () => {
  it("opens a PR from a fresh docsworth/ branch and leaves main untouched", async () => {
    const before = gh.file(DEPLOY);
    const r = asPr(await service("alice").proposeEdit({
      id: "rb-deploy-prod",
      edits: [{ old: "for at least 30 minutes", new: "for at least 45 minutes" }],
      reason: "Staging soak time was raised to 45 minutes in October.",
    }));
    expect(r.branch).toMatch(/^docsworth\/propose\/rb-deploy-prod-\d{8}T\d{6}-[0-9a-f]{6}$/);
    expect(r.pr_url).toBe("https://github.com/acme/knowledge/pull/1");
    expect(gh.file(DEPLOY)).toBe(before);
    expect(gh.file(DEPLOY, r.branch)).toContain("for at least 45 minutes");
    expect(gh.pulls[0]).toMatchObject({ head: r.branch, base: "main", title: "Proposed edit: Deploy to production" });
    expect(gh.pulls[0]?.body).toMatch(/Staging soak time[\s\S]*on behalf of @alice/);
    // Neutral, as in draft_page: a person in the web app may have written the reason, and
    // the server can't tell who did.
    expect(gh.pulls[0]?.body).toContain("\n**Reason given:**\n\nStaging soak time was raised to 45 minutes in October.\n");
  });

  // R18 (the write path's moves, attachments and PR updates): without those arguments a proposal
  // makes exactly the calls it made before them, one file through the contents API.
  it("makes the same calls as before the Git Data API was added: one GET, one ref, one PUT, one PR", async () => {
    await service("alice").proposeEdit({ id: "rb-deploy-prod", edits: [{ old: "30 minutes", new: "45 minutes" }], reason: "r" });
    const writePath = gh.requests
      .map((q) => `${q.method} ${q.path.replace(/^\/repos\/acme\/knowledge/, "")}`)
      .filter((k) => /^\w+ \/(contents|git|pulls)\b/.test(k));
    expect(writePath).toEqual([
      `GET /contents/${DEPLOY}`,
      "GET /git/ref/heads/main",
      "POST /git/refs",
      `PUT /contents/${DEPLOY}`,
      "POST /pulls",
    ]);
  });

  it("puts to exactly the branch it created", async () => {
    await service("alice").proposeEdit({ id: "rb-deploy-prod", edits: [{ old: "30 minutes", new: "45 minutes" }], reason: "r" });
    const created = gh.requests.find((q) => q.method === "POST" && q.path.endsWith("/git/refs"))?.body as { ref: string };
    const put = gh.requests.find((q) => q.method === "PUT")?.body as { branch: string };
    expect(created.ref).toBe(`refs/heads/${put.branch}`);
  });

  it.each([
    [[{ old: "this text is not on the page", new: "x" }], /not found/],
    [[{ old: "shipyard", new: "x" }], /more than once/],
    [[], /no edits/],
  ])("rejects bad edits %j without creating a branch", async (edits, message) => {
    await expect(service("alice").proposeEdit({ id: "rb-deploy-prod", edits, reason: "r" })).rejects.toThrow(message);
    expect(gh.createdBranches.size).toBe(0);
  });

  it.each(["owner_team: platform", "acl: internal", "last_verified: 2026-10-15", "id: rb-deploy-prod"])(
    "refuses to change the protected field `%s`",
    async (line) => {
      const [field] = line.split(":");
      const current = gh.file(DEPLOY)!;
      const tampered = current.includes(line)
        ? current.replace(line, `${field}: changed`)
        : current.replace("review_every: 90d", `review_every: 90d\n${field}: security`);
      await expect(service("alice").proposeEdit({ id: "rb-deploy-prod", content: tampered, reason: "r" })).rejects.toThrow(
        new RegExp(`may not change \`${field}\``),
      );
    },
  );

  it("requires exactly one of edits, body or content, and a reason", async () => {
    await expect(service("alice").proposeEdit({ id: "rb-deploy-prod", body: "x", content: "x", reason: "r" })).rejects.toThrow("give exactly one of `edits`, `body`, `content` or `append`");
    await expect(service("alice").proposeEdit({ id: "rb-deploy-prod", reason: "r" })).rejects.toMatchObject({ code: "invalid" });
    await expect(service("alice").proposeEdit({ id: "rb-deploy-prod", content: "x", edits: [], reason: "r" })).rejects.toMatchObject({ code: "invalid" });
    await expect(service("alice").proposeEdit({ id: "rb-deploy-prod", content: "x", reason: " " })).rejects.toMatchObject({ code: "invalid" });
  });

  it("refuses callers without push access", async () => {
    await expect(service("viewer").proposeEdit({ id: "rb-deploy-prod", content: "x", reason: "r" })).rejects.toMatchObject({ code: "forbidden" });
  });

  it("answers hidden pages exactly like unknown ones", async () => {
    const hidden = await service("alice").proposeEdit({ id: "rb-rotate-db-creds", content: "x", reason: "r" }).catch((e: Error) => e.message);
    const unknown = await service("alice").proposeEdit({ id: "nope", content: "x", reason: "r" }).catch((e: Error) => e.message);
    expect(hidden).toBe("no page with id `rb-rotate-db-creds`");
    expect(unknown).toBe("no page with id `nope`");
  });

  it("taint check: after reading a team page, refuses to write to a broader page", async () => {
    const s = service("sam");
    await s.read({ id: "rb-rotate-db-creds" });
    await expect(s.proposeEdit({ id: "rb-deploy-prod", edits: [{ old: "30 minutes", new: "45 minutes" }], reason: "r" })).rejects.toThrow(
      /restricted to @acme\/security/,
    );
    // Same audience is fine.
    const ok = await s.proposeEdit({ id: "rb-rotate-db-creds", edits: [{ old: "1 hour", new: "2 hours" }], reason: "r" });
    expect(ok.pr_url).toMatch(/pull\/1$/);
  });

  it.each([
    ["search results", (s: KnowledgeService) => s.search({ query: "rotate database credentials vault" })],
    ["search excluded entries", (s: KnowledgeService) => s.search({ query: "ledger journal postings" })],
    ["list by type", (s: KnowledgeService) => s.list({ type: "policy" })],
    ["stale", (s: KnowledgeService) => s.stale({ owner_team: "payments" })],
  ])("taint check: %s with a team page also taint the session", async (_name, touch) => {
    // sam is on security and payments, so both team pages are visible to them.
    gh.users.sam = { login: "sam", teams: ["security", "payments"], push: true };
    const s = service("sam");
    await touch(s);
    await expect(s.proposeEdit({ id: "rb-deploy-prod", edits: [{ old: "30 minutes", new: "45 minutes" }], reason: "r" })).rejects.toThrow(/restricted to @acme\//);
  });

  it("keeps the branch and returns the PR when the create-PR response is lost", async () => {
    const realFetch = gh.fetch;
    const lossy = new GitHubClient("alice", {
      fetch: async (url, init) => {
        if (String(url).endsWith("/pulls") && init?.method === "POST") {
          await realFetch(url, init); // GitHub records the PR...
          throw new TypeError("fetch failed: socket hang up"); // ...but the response never arrives
        }
        return realFetch(url, init);
      },
    });
    const s = new KnowledgeService(acme.root, new IdentityProvider(loadConfig(acme.root), lossy), () => NOW);
    const r = asPr(await s.proposeEdit({ id: "rb-deploy-prod", edits: [{ old: "30 minutes", new: "45 minutes" }], reason: "r" }));
    expect(r.pr_url).toMatch(/\/pull\/1$/);
    expect(gh.branches.has(r.branch)).toBe(true);
  });

  it("cleans up its branch when the PR cannot be opened", async () => {
    const realFetch = gh.fetch;
    const failing = new GitHubClient("alice", {
      fetch: (url, init) => (String(url).endsWith("/pulls") ? Promise.resolve(new Response('{"message":"boom"}', { status: 500 })) : realFetch(url, init)),
    });
    const s = new KnowledgeService(acme.root, new IdentityProvider(loadConfig(acme.root), failing), () => NOW);
    await expect(s.proposeEdit({ id: "rb-deploy-prod", edits: [{ old: "30 minutes", new: "45 minutes" }], reason: "r" })).rejects.toThrow(/500/);
    expect([...gh.branches.keys()]).toEqual(["main"]);
  });

  // The page on main must be the one resolved here (id, owner, audience) before the change is
  // applied to it, as a move, an attachment and verify already check: otherwise an `acl` narrowed
  // on main since the load can be written into from the old view, and whether an edit's `old` text
  // matched would say what the narrowed page holds.
  it.each([
    ["an audience", (t: string) => t.replace("owner_team: platform\n", "owner_team: platform\nacl: security\n")],
    ["an owner", (t: string) => t.replace("owner_team: platform", "owner_team: sre")],
    ["an id", (t: string) => t.replace("id: rb-deploy-prod", "id: rb-deploy-prod-2")],
  ])("refuses when main's page has %s the checkout's doesn't, the same whether an edit matches or not", async (_, change) => {
    const before = gh.file(DEPLOY)!;
    const changed = change(before);
    expect(changed).not.toBe(before);
    gh.push("main", DEPLOY, changed);
    const stale = { code: "unavailable", message: "`rb-deploy-prod` on main no longer matches the server's checkout; update the checkout, then try again" };
    for (const form of [
      { edits: [{ old: "30 minutes", new: "45 minutes" }] },
      { edits: [{ old: "text that isn't on the page", new: "x" }] },
      { append: "One more step." },
      { frontmatter: { title: "Deploy" } },
    ])
      await expect(service("alice").proposeEdit({ id: "rb-deploy-prod", reason: "r", ...form })).rejects.toMatchObject(stale);
    expect([...gh.branches.keys()]).toEqual(["main"]);
    expect(gh.pulls).toEqual([]);
  });
});

describe("verify", () => {
  it("is owner-only", async () => {
    await expect(service("sam").verify({ id: "rb-deploy-prod" })).rejects.toThrow("only members of @acme/platform can verify `rb-deploy-prod`");
    expect(gh.createdBranches.size).toBe(0);
  });

  // A canonical page is verified by a record, with no PR (verify-record.test.ts); a draft keeps its PR.
  // That PR makes it canonical, as verify does in a folder and from the CLI: a draft whose verify
  // only renewed its date stayed uncitable once merged (round 6 of the dogfood, 2026-12-16).
  it("makes a draft canonical and renews its review date, through a PR", async () => {
    const path = "knowledge/runbooks/scale-k8s-cluster.md";
    const draft = gh.file(path)!.replace("status: canonical", "status: draft");
    writeFileSync(join(acme.root, path), draft);
    gh.push("main", path, draft);
    const r = asPr(await readAndVerify(service("alice"), "rb-scale-cluster"));
    if (!("pr_number" in r)) throw new Error("a draft's verify opens a PR");
    const after = gh.file(path, r.branch)!;
    expect(r.last_verified).toBe("2026-11-02");
    expect(after).toBe(draft.replace("status: draft", "status: canonical").replace("last_verified: 2026-08-01", "last_verified: 2026-11-02"));
    expect(gh.pulls[0]?.title).toBe("Verify: Scale the Kubernetes cluster (2026-11-02)");
  });

  it("refuses a deprecated page, as verify does in a folder, and opens nothing", async () => {
    const path = "knowledge/runbooks/scale-k8s-cluster.md";
    const deprecated = gh.file(path)!.replace("status: canonical", "status: deprecated");
    writeFileSync(join(acme.root, path), deprecated);
    gh.push("main", path, deprecated);
    // Not read either, which isn't what it's told: reading it wouldn't help.
    await expect(service("alice").verify({ id: "rb-scale-cluster" })).rejects.toMatchObject({
      code: "invalid",
      message: "can't verify `rb-scale-cluster`: it's deprecated: verify doesn't make it citable again",
    });
    expect(gh.createdBranches.size).toBe(0);
    expect(gh.pulls).toEqual([]);
  });

  // A verify PR's diff shows its reviewer only the status and date it changes, so it must not make
  // citable a text nobody read: the default branch's file must be the one the caller read.
  describe("makes citable only the text that was read", () => {
    const path = "knowledge/runbooks/scale-k8s-cluster.md";
    let draft: string;
    beforeEach(() => {
      draft = gh.file(path)!.replace("status: canonical", "status: draft");
      writeFileSync(join(acme.root, path), draft);
    });
    const unread = { code: "unavailable", message: "`rb-scale-cluster` on main isn't the text you read; update the checkout (a change it has to the page must be merged first), read it again, then verify" };

    it("refuses where main's file has changed since the checkout, and opens nothing", async () => {
      const changed = draft.replace("## Steps", "## Steps\n\nA step merged on main that this checkout hasn't read.");
      expect(changed).not.toBe(draft);
      gh.push("main", path, changed);
      await expect(readAndVerify(service("alice"), "rb-scale-cluster")).rejects.toMatchObject(unread);
      expect(gh.createdBranches.size).toBe(0);
      expect(gh.pulls).toEqual([]);
    });

    // The checkout has main's text already, so reading the page again is all there is to do.
    it("refuses a version the caller read before, though main is the checkout's", async () => {
      gh.push("main", path, draft);
      const before = gitBlobSha(Buffer.from(gh.file(path)!.replace("status: draft", "status: draft\n"), "utf8"));
      await expect(overHttp(service("alice")).verify({ id: "rb-scale-cluster", version: before })).rejects.toMatchObject({
        code: "unavailable",
        message: "`rb-scale-cluster` changed since you opened it; reload it and read the change before verifying",
      });
      expect(gh.createdBranches.size).toBe(0);
    });

    it("opens the PR for the version read", async () => {
      gh.push("main", path, draft);
      const r = asPr(await overHttp(service("alice")).verify({ id: "rb-scale-cluster", version: gitBlobSha(Buffer.from(draft, "utf8")) }));
      if (!("pr_number" in r)) throw new Error("a draft's verify opens a PR");
      expect(gh.file(path, r.branch)).toContain("status: canonical");
    });

    // That check runs when the PR opens. A change to the page merged on main afterwards still merges
    // cleanly with the PR's change to the status and date, and the PR's diff still shows its reviewer
    // only those: on real GitHub (2026-12-18), a verify PR built this way stayed mergeable, "clean",
    // after a body edit merged under it, and merging it made the edited text canonical. So check_pr
    // and the page's open PRs (ui_page_prs) say when an open verify PR would do that: `outdated`.
    describe("says when an open verify PR would make citable text nobody read", () => {
      const OUTDATED =
        "Open, but merging it now would make citable text its verifier didn't read: the page changed on main since this verify PR opened, or the PR did. Close it, read the page again, then verify again.";
      const WAITING = "Open and waiting for review by @acme/platform; the default branch is unchanged.";
      let pr: { pr_number: number; branch: string };
      beforeEach(async () => {
        forgetPrFiles();
        gh.push("main", path, draft);
        const r = asPr(await readAndVerify(service("alice"), "rb-scale-cluster"));
        if (!("pr_number" in r)) throw new Error("a draft's verify opens a PR");
        pr = r;
      });
      /** check_pr's `outdated` and note, and ui_page_prs's `outdated`, for the verify PR. */
      const seen = async () => {
        const checked = await service("alice").checkPr({ pr_number: pr.pr_number });
        const listed = await service("alice").uiPagePrs({ id: "rb-scale-cluster" });
        if (!listed.checked) throw new Error(listed.why);
        return { outdated: checked.outdated, note: checked.note, listed: listed.prs.find((p) => p.number === pr.pr_number)?.outdated };
      };

      // Where the merge happens, the PR says so too.
      it("says on the PR, for whoever merges it, to merge it only while the page is the text verified", async () => {
        expect(gh.pulls.find((p) => p.number === pr.pr_number)?.body).toBe(
          "@alice (@acme/platform) verified `rb-scale-cluster` on 2026-11-02 via Docsworth `verify`.\n\n" +
            "Merge this only while `knowledge/runbooks/scale-k8s-cluster.md` on `main` is the text verified. GitHub would also merge it over a later change to the page, which this diff doesn't show, and make that change citable unread. Docsworth's `check_pr`, and the page's Pending changes in the web app, call this PR outdated once that's so: then close it, and verify again.",
        );
      });

      it("not while the page on main is the text read, whatever else changes on main", async () => {
        expect(await seen()).toEqual({ outdated: false, note: WAITING, listed: false });
        gh.push("main", DEPLOY, `${gh.file(DEPLOY)!}\nAnother page's change.\n`);
        expect(await seen()).toEqual({ outdated: false, note: WAITING, listed: false });
      });

      it("once a change to the page lands on main", async () => {
        gh.push("main", path, draft.replace("## Steps", "## Steps\n\nA step merged on main after the verify PR opened."));
        expect(await seen()).toEqual({ outdated: true, note: OUTDATED, listed: true });
      });

      it("once the page is gone from main", async () => {
        gh.push("main", path, null);
        expect(await seen()).toEqual({ outdated: true, note: OUTDATED, listed: true });
      });

      it("once a commit is added to the PR, as GitHub's Update branch adds one", async () => {
        gh.push(pr.branch, path, gh.file(path, pr.branch)!.replace("## Steps", "## Steps\n\nA step added on the PR's branch."));
        expect(await seen()).toEqual({ outdated: true, note: OUTDATED, listed: true });
      });

      // A merge whose first parent is main's head: that parent's page is main's, and its diff against
      // main shows only the status and date. It carries no record of what was read.
      it("once the PR's head is a merge, whichever parent comes first", async () => {
        const changed = draft.replace("## Steps", "## Steps\n\nA step merged on main after the verify PR opened.");
        gh.push("main", path, changed);
        const onPr = gh.file(path, pr.branch)!.replace("## Steps", "## Steps\n\nA step merged on main after the verify PR opened.");
        gh.mergePush(pr.branch, [gh.head("main"), gh.head(pr.branch)], path, onPr);
        expect(await seen()).toEqual({ outdated: true, note: OUTDATED, listed: true });
      });

      // What verify read is in its commit's message, which a rebase or an amend keeps: the commit's
      // parent isn't a record of it, since a rebase moves that onto main's changed page.
      it("says in its commit which text it read, and which it wrote", async () => {
        const message = gh.commits.get(gh.head(pr.branch))?.message;
        const wrote = gitBlobSha(Buffer.from(gh.file(path, pr.branch)!, "utf8"));
        expect(message).toBe(`docs(rb-scale-cluster): verified 2026-11-02\n\nDocsworth-Read-Blob: ${gitBlobSha(Buffer.from(draft, "utf8"))}\nDocsworth-Wrote-Blob: ${wrote}`);
      });

      /** The PR's branch made one commit on main's head, as a person could push it: by default with verify's own message. */
      const pushedByHand = async (changes: Parameters<typeof commitFiles>[3], message = gh.commits.get(gh.head(pr.branch))!.message) => {
        const client = new GitHubClient("alice", { fetch: gh.fetch });
        gh.rewind(pr.branch, await commitFiles(client, "acme/knowledge", gh.head("main"), changes, message));
      };
      const canonical = () => Buffer.from(gh.file(path, pr.branch)!, "utf8");
      const changedOnMain = () => draft.replace("## Steps", "## Steps\n\nA step merged on main after the verify PR opened.");

      // Codex's review: rebased, its head is one commit again, on a parent whose page is main's.
      it("once it's rebased onto main after the page changed there", async () => {
        gh.push("main", path, changedOnMain());
        await pushedByHand([{ path, bytes: Buffer.from(changedOnMain().replace("status: draft", "status: canonical").replace("last_verified: 2026-08-01", "last_verified: 2026-11-02"), "utf8") }]);
        expect(gh.file(path, pr.branch)).toContain("A step merged on main after the verify PR opened.");
        expect(await seen()).toEqual({ outdated: true, note: OUTDATED, listed: true });
      });

      // Codex's second review: amended, its message kept, it records what verify read and main's
      // page is still that, but the page it would merge isn't what verify wrote.
      it("once its page is amended, its message kept, though main's page is the text read", async () => {
        await pushedByHand([{ path, bytes: Buffer.from(gh.file(path, pr.branch)!.replace("## Steps", "## Steps\n\nA step amended into the verify commit."), "utf8") }]);
        expect(gh.file(path)).toBe(draft);
        expect(await seen()).toEqual({ outdated: true, note: OUTDATED, listed: true });
      });

      it("once a commit is added to the PR, and the page is gone from main", async () => {
        gh.push(pr.branch, path, gh.file(path, pr.branch)!.replace("## Steps", "## Steps\n\nA step added on the PR's branch."));
        gh.push("main", path, null);
        expect(await seen()).toEqual({ outdated: true, note: OUTDATED, listed: true });
      });

      // Docsworth's verify PR modifies the page alone: any other shape is outdated, with verify's own
      // record, and nothing of its other files is read.
      it("when it changes another file too, though main changed neither", async () => {
        // A page listed after this one, so this page is the PR's first file.
        const later = "knowledge/runbooks/sre-incident-response.md";
        await pushedByHand([
          { path, bytes: canonical() },
          { path: later, bytes: Buffer.from(`${gh.file(later)!}\nAnother page's change.\n`, "utf8") },
        ]);
        expect(await seen()).toEqual({ outdated: true, note: OUTDATED, listed: true });
      });

      it("when it moves the page, which main changed at its old path", async () => {
        const moved = "knowledge/runbooks/scale-cluster.md";
        await pushedByHand([
          { path: moved, bytes: Buffer.from(draft, "utf8") },
          { path, delete: true },
        ]);
        gh.push("main", path, changedOnMain());
        expect(await seen()).toEqual({ outdated: true, note: OUTDATED, listed: true });
      });

      it("only while it's open", async () => {
        gh.push("main", path, draft.replace("## Steps", "## Steps\n\nA step merged on main after the verify PR opened."));
        gh.closePull(pr.pr_number);
        expect((await service("alice").checkPr({ pr_number: pr.pr_number })).outdated).toBeUndefined();
      });
    });
  });

  // A second press of Verify opened a second, identical PR (logos-knowledge #8 and #10, round 6 of the
  // dogfood, 2026-12-17). One verify PR per page is open at a time, and the refusal names it.
  describe("opens no second verify PR while one is open on the page", () => {
    const path = "knowledge/runbooks/scale-k8s-cluster.md";
    beforeEach(() => {
      // PR numbers and commits repeat between fakes.
      forgetPrFiles();
      const draft = gh.file(path)!.replace("status: canonical", "status: draft");
      writeFileSync(join(acme.root, path), draft);
      gh.push("main", path, draft);
    });
    /** The refusal, by what it could tell of the open PR: still the text on main, outdated, or unread. */
    const open = (n: number, state: "current" | "outdated" | "unread") => ({
      code: "invalid",
      message:
        `a verify PR for \`rb-scale-cluster\` is already open: #${n} (https://github.com/acme/knowledge/pull/${n})` +
        {
          current: ", and the page on main is still the text it verified. Merge it to make the page canonical",
          outdated: ", but merging it now would make citable text its verifier didn't read: the page changed on main since it opened, or the PR did. Close it, read the page again, then verify again",
          unread: ". Merge it to make the page canonical, or, if the page changed since it was opened, close it and verify again",
        }[state],
    });
    const verifyPr = async () => {
      const r = asPr(await readAndVerify(service("alice"), "rb-scale-cluster"));
      if (!("pr_number" in r)) throw new Error("a draft's verify opens a PR");
      return r;
    };

    it("refuses a second verify, naming the open PR, and opens nothing", async () => {
      const first = await verifyPr();
      await expect(readAndVerify(service("alice"), "rb-scale-cluster")).rejects.toMatchObject(open(first.pr_number, "current"));
      expect(gh.pulls).toHaveLength(1);
      expect(gh.createdBranches.size).toBe(1);
    });

    // An outdated PR mustn't be merged, so the refusal says to close it rather than merge it: in the
    // same words as check_pr's note on it.
    it("says the open PR is outdated once the page changed on main, and to close it", async () => {
      const first = await verifyPr();
      gh.push("main", path, gh.file(path)!.replace("## Steps", "## Steps\n\nA step merged on main after the verify PR opened."));
      await expect(readAndVerify(service("alice"), "rb-scale-cluster")).rejects.toMatchObject(open(first.pr_number, "outdated"));
      expect(gh.createdBranches.size).toBe(1);
    });

    // Where GitHub won't say, it says what it said before it could tell, and why on stderr.
    it("says what it can when it can't read the open PR's commit to tell", async () => {
      const first = await verifyPr();
      gh.faults.push({ method: "GET", path: new RegExp(`/git/commits/${gh.head(first.branch)}$`), when: "before", status: 403 });
      const said = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
      try {
        await expect(readAndVerify(service("alice"), "rb-scale-cluster")).rejects.toMatchObject(open(first.pr_number, "unread"));
        expect(said.mock.calls.map((c) => String(c[0])).join("")).toMatch(new RegExp(`^docsworth: verify: couldn't tell whether #${first.pr_number} is outdated \\(.*403.*\\)\\n$`, "m"));
      } finally {
        said.mockRestore();
      }
    });

    it("opens another once that PR is closed", async () => {
      const first = await verifyPr();
      gh.closePull(first.pr_number);
      const second = await verifyPr();
      expect(second.pr_number).not.toBe(first.pr_number);
      expect(gh.pulls.filter((p) => p.state === "open")).toHaveLength(1);
    });

    // A branch's name is anyone's with push to choose: the PR's own files say which page it changes.
    it("knows a verify PR by the file it changes, not by its branch's name", async () => {
      gh.rawPull({ head: "docsworth/verify/rb-scale-cluster-20261101T090000-aaaaaa", files: [{ filename: DEPLOY, status: "modified", content: "elsewhere\n" }] });
      // A branch cut from main with one commit on it, as a person pushes one: GitHub always has a
      // PR's head commit, and this one's message records nothing of what was read.
      const other = "docsworth/verify/rb-other-20261101T090000-bbbbbb";
      gh.rewind(other, gh.head("main"));
      gh.push(other, path, "this page\n");
      const n = gh.rawPull({ head: other, files: [{ filename: path, status: "modified", content: "this page\n" }] });
      // So nothing vouches for it.
      await expect(readAndVerify(service("alice"), "rb-scale-cluster")).rejects.toMatchObject(open(n, "outdated"));
      expect(gh.createdBranches.size).toBe(0);
    });

    // A fork's PR isn't Docsworth's, whatever its branch: anyone without push could open one, and
    // must not be able to hold an owner's verify.
    it("lets a verify PR of another page, an edit of this one and a fork's PR be", async () => {
      gh.rawPull({ head: "docsworth/verify/rb-deploy-prod-20261101T090000-aaaaaa", files: [{ filename: DEPLOY, status: "modified", content: "another page\n" }] });
      gh.rawPull({ head: "docsworth/propose/rb-scale-cluster-20261101T090000-bbbbbb", files: [{ filename: path, status: "modified", content: "an edit\n" }] });
      gh.rawPull({ head: "fix-typo", files: [{ filename: path, status: "modified", content: "by hand\n" }] });
      gh.rawPull({ head: "docsworth/verify/rb-scale-cluster-20261101T090000-cccccc", headRepoId: 999, files: [{ filename: path, status: "modified", content: "a fork's\n" }] });
      const r = await verifyPr();
      expect(r.pr_number).toBe(5);
    });

    // One PR GitHub won't list the files of says nothing of the others.
    it("passes over a PR whose files GitHub won't list, and still finds the page's", async () => {
      const first = await verifyPr();
      const n = gh.rawPull({ head: "docsworth/verify/rb-scale-cluster-20261101T090000-dddddd", files: [{ filename: path, status: "modified", content: "unread\n" }] });
      gh.faults.push({ method: "GET", path: new RegExp(`/pulls/${n}/files`), when: "before", status: 403 });
      const said = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
      try {
        await expect(readAndVerify(service("alice"), "rb-scale-cluster")).rejects.toMatchObject(open(first.pr_number, "current"));
        expect(said.mock.calls.map((c) => String(c[0])).join("")).toMatch(new RegExp(`^docsworth: verify: couldn't read the files of #${n} to look for a verify PR of \`rb-scale-cluster\` \\(.*403.*\\); passing over it\\n$`, "m"));
      } finally {
        said.mockRestore();
      }
    });

    // Nothing could be checked, which isn't a reason to refuse: a duplicate PR costs less than a verify
    // refused while GitHub's list of PRs is down. It says so on stderr.
    it("still opens its PR when GitHub doesn't list the open PRs, and says it couldn't check", async () => {
      await verifyPr();
      gh.listError = { status: 502, json: { message: "Bad gateway" } };
      const said = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
      try {
        const second = await verifyPr();
        expect(second.pr_number).toBe(2);
        expect(said.mock.calls.map((c) => String(c[0])).join("")).toMatch(/^docsworth: verify: couldn't list the open pull requests to look for a verify PR of `rb-scale-cluster` \(.*Bad gateway.*\); opening one anyway\n$/m);
      } finally {
        said.mockRestore();
      }
    });
  });

  // An identity that can't write (one built without the folder) isn't handed a page to verify either.
  it("in local-only mode is unavailable to an identity that can't write, on either surface", async () => {
    const id = { mode: "local" as const, login: null, teams: new Set<string>(), repoAccess: true, canWrite: false };
    const local = new KnowledgeService("examples/acme", { get: async () => id, fresh: async () => id, github: null }, () => NOW);
    await expect(local.verify({ id: "rb-deploy-prod" })).rejects.toMatchObject({ code: "unavailable", message: "writes need github.repo in .knowledge/config.yaml and a GitHub token" });
    local.surface = "http";
    await expect(local.verify({ id: "rb-deploy-prod" })).rejects.toMatchObject({ code: "unavailable", message: "writes need github.repo in .knowledge/config.yaml and a GitHub token" });
    local.close();
  });
});

describe("edit primitives", () => {
  it("applies sequential exact edits", () => {
    expect(applyEdits("a b c", [{ old: "a", new: "x" }, { old: "c", new: "z" }])).toBe("x b z");
  });
  it("sets last_verified without touching anything else: only the value, where YAML has it", () => {
    const src = "---\ntitle: T\nlast_verified: 2026-01-01   \nreview_every: 90d\n---\nbody last_verified: keep\n";
    expect(rewriteFrontmatter(src, { last_verified: "2026-11-02" }, [])).toEqual({ text: "---\ntitle: T\nlast_verified: 2026-11-02   \nreview_every: 90d\n---\nbody last_verified: keep\n", moved: [], left: [] });
  });
});
