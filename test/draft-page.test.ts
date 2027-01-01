import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type AuditEvent, AuditLog, type AuditSink } from "../src/core/audit-log.js";
import { loadConfig } from "../src/core/config.js";
import { GitHubClient } from "../src/core/github.js";
import { IdentityProvider, LOCAL_IDENTITY } from "../src/core/identity.js";
import { auditTransport } from "../src/core/mcp/audit-transport.js";
import { createMcpServer } from "../src/core/mcp/server.js";
import { lintRepo } from "../src/core/lint.js";
import { buildNewPage } from "../src/core/new-page.js";
import { isPage, loadRepo, parsePage } from "../src/core/repo.js";
import { KnowledgeService, ToolError } from "../src/core/service.js";
import { FakeGitHub } from "./fake-github.js";
import { acmeOnGitHub, copyAcme, fixedIdentity, NOW } from "./helpers.js";

let acme: ReturnType<typeof acmeOnGitHub>;
let gh: FakeGitHub;
beforeEach(() => {
  acme = acmeOnGitHub();
  gh = new FakeGitHub(
    "acme/knowledge",
    "acme",
    {
      alice: { login: "alice", teams: ["platform"], push: true },
      pat: { login: "pat", teams: ["payments"], push: true },
      riley: { login: "riley", teams: ["sre"], push: true },
      sam: { login: "sam", teams: ["security"], push: true },
      viewer: { login: "viewer", teams: ["platform"], push: false },
    },
    acme.root,
  );
});
afterEach(() => {
  acme.cleanup();
  // No test here may ever write to the default branch.
  expect(gh.violations).toEqual([]);
});

const service = (token: string, fetch = gh.fetch) =>
  new KnowledgeService(acme.root, new IdentityProvider(loadConfig(acme.root), new GitHubClient(token, { fetch })), () => NOW);
/** A runbook's text (acme's flush-cdn-cache) under another id, and, given them, another audience and title. */
const page = (id: string, o: { acl?: string; title?: string } = {}) => {
  let text = readFileSync(join(acme.root, "knowledge/runbooks/flush-cdn-cache.md"), "utf8").replace("id: rb-flush-cdn", `id: ${id}`);
  if (o.acl) text = text.replace(`id: ${id}\n`, `id: ${id}\nacl: ${o.acl}\n`);
  if (o.title) text = text.replace(/^title: .*$/m, `title: ${o.title}`);
  return text;
};
const DRAFT = { type: "runbook", title: "Drain a Kafka partition", owner_team: "platform", body: "# Drain a Kafka partition\n\n## Steps\n\n1. Pause the consumer.\n", reason: "From the INC-412 thread." } as const;
const rejection = (p: Promise<unknown>) => p.then(() => undefined, (e: unknown) => e as ToolError);

describe("draft_page: a new page as a draft PR (R8)", () => {
  it("names the page itself, opens a draft PR from a docsworth/draft/ branch, and leaves main untouched", async () => {
    const r = await service("alice").draftPage(DRAFT);
    // Readable: the title's words, no random end (finding 27).
    expect(r.id).toBe("rb-drain-a-kafka-partition");
    expect(r.path).toBe("knowledge/runbooks/drain-a-kafka-partition.md");
    expect(r.branch).toMatch(/^docsworth\/draft\/rb-drain-a-kafka-partition-\d{8}T\d{6}-[0-9a-f]{6}$/);
    expect(gh.file(r.path)).toBeUndefined();
    const page = parsePage(r.path, gh.file(r.path, r.branch)!);
    expect(isPage(page) && page).toMatchObject({ id: r.id, title: DRAFT.title, type: "runbook", status: "draft", owner_team: "platform", last_verified: "2026-11-02", review_every: "90d", acl: "internal" });
    expect(gh.pulls[0]).toMatchObject({ head: r.branch, base: "main", title: "Draft: Drain a Kafka partition", draft: true });
    expect(gh.pulls[0]?.body).toMatch(/From the INC-412 thread[\s\S]*Written by an agent for @alice/);
    expect(gh.pulls[0]?.body).toContain("\n**Reason given:**\n\nFrom the INC-412 thread.\n");
    // Who makes it citable, and where: verifying a draft is the step its owners can't see from the PR.
    expect(gh.pulls[0]?.body).toContain(
      "so agents can't cite it until, once this is merged, a member of @acme/platform verifies it (in the web app, the overview lists the drafts their teams own, and Verify is under the page's notice that it's a draft) and that verify PR is merged, which makes it canonical.",
    );
  });

  it("gives a second draft of the same title, while the first is open, the next number", async () => {
    const a = await service("alice").draftPage(DRAFT);
    const b = await service("alice").draftPage(DRAFT);
    expect([a.id, b.id]).toEqual(["rb-drain-a-kafka-partition", "rb-drain-a-kafka-partition-2"]);
    expect(b.path).toBe("knowledge/runbooks/drain-a-kafka-partition-2.md");
  });

  it("numbers a title that ends in a number past the drafts that took it: Foo, Foo, Foo 2", async () => {
    const ids = [];
    for (const title of ["Foo", "Foo", "Foo 2"]) ids.push((await service("alice").draftPage({ ...DRAFT, title })).id);
    expect(ids).toEqual(["rb-foo", "rb-foo-2", "rb-foo-2-2"]);
  });

  it("cuts a long title at a word boundary, never mid-word", async () => {
    const r = await service("alice").draftPage({ ...DRAFT, title: "Deploy a commit Railway skipped and check its status afterwards" });
    expect(r.id).toBe("rb-deploy-a-commit-railway-skipped");
  });

  it("follows CODEOWNERS rules on file names: a payments runbook lands where payments owns", async () => {
    const r = await service("pat").draftPage({ ...DRAFT, title: "Payments refund delay", owner_team: "payments" });
    expect(r.path).toBe("knowledge/runbooks/payments-refund-delay.md");
  });

  describe("CODEOWNERS prefix routing: a `<team>-` name where the directory is another team's", () => {
    it.each([
      ["pat", "payments"],
      ["riley", "sre"],
    ])("%s drafts a %s runbook into runbooks/, named so CODEOWNERS gives it to that team, and it lints there", async (token, team) => {
      const r = await service(token).draftPage({ ...DRAFT, owner_team: team });
      expect(r.id).toBe(`rb-${team}-drain-a-kafka-partition`);
      expect(r.path).toBe(`knowledge/runbooks/${r.id.slice(3)}.md`);
      expect(gh.file(r.path)).toBeUndefined();
      expect(gh.pulls[0]).toMatchObject({ head: r.branch, base: "main", draft: true });
      // The file from the PR branch, written into the repo, lints clean where it landed.
      writeFileSync(join(acme.root, r.path), gh.file(r.path, r.branch)!);
      const repo = loadRepo(acme.root);
      expect(repo.byId.get(r.id)).toMatchObject({ owner_team: team, status: "draft" });
      expect(lintRepo(repo, NOW).diagnostics.filter((d) => d.path === r.path && d.severity === "error")).toEqual([]);
    });

    it("keeps the plain name where it already works: no prefix for the directory's own team or a title that starts with the team", async () => {
      expect((await service("alice").draftPage(DRAFT)).path).toBe("knowledge/runbooks/drain-a-kafka-partition.md");
      expect((await service("pat").draftPage({ ...DRAFT, title: "Payments: drain a partition", owner_team: "payments" })).path).toBe("knowledge/runbooks/payments-drain-a-partition.md");
    });

    it("numbers a taken `<team>-` name", async () => {
      writeFileSync(join(acme.root, "knowledge/runbooks/payments-drain-a-kafka-partition.md"), page("rb-other"));
      const r = await service("pat").draftPage({ ...DRAFT, owner_team: "payments" });
      expect(r.id).toBe("rb-payments-drain-a-kafka-partition-2");
      expect(r.path).toBe("knowledge/runbooks/payments-drain-a-kafka-partition-2.md");
    });
  });

  it("reads `dir` from the repository's top where it begins with the knowledge root, as `read` gives a page's path", async () => {
    expect((await service("alice").draftPage({ ...DRAFT, dir: "knowledge/runbooks/kafka/" })).path).toBe("knowledge/runbooks/kafka/drain-a-kafka-partition.md");
    // The root itself, where CODEOWNERS' own rule for it decides.
    const e = await rejection(service("alice").draftPage({ ...DRAFT, owner_team: "nobody", dir: "knowledge" }));
    expect(e?.message).toContain(" there (knowledge/) ");
    // Whatever folders are there: one in the root with the root's own name is given in full.
    mkdirSync(join(acme.root, "knowledge/knowledge/runbooks"), { recursive: true });
    writeFileSync(join(acme.root, "knowledge/knowledge/runbooks/x.md"), page("rb-x"));
    const at = async (dir: string) => (await rejection(service("alice").draftPage({ ...DRAFT, owner_team: "nobody", dir })))?.message;
    expect(await at("knowledge/runbooks")).toContain(" there (knowledge/runbooks/) ");
    expect(await at("knowledge/knowledge/runbooks")).toContain(" there (knowledge/knowledge/runbooks/) ");
  });

  it("notes where the content came from, as an autolink", async () => {
    const r = await service("alice").draftPage({ ...DRAFT, source_url: "https://mail.google.com/mail/u/0/#inbox/FMfcg" });
    expect(gh.file(r.path, r.branch)).toContain("> Captured from <https://mail.google.com/mail/u/0/#inbox/FMfcg> on 2026-11-02. Review it before merging.");
  });

  it("normalizes a source URL into one autolink, so it can't add markdown of its own", async () => {
    const r = await service("alice").draftPage({ ...DRAFT, source_url: "https://x.example/a> [click](https://evil.example)" });
    expect(gh.file(r.path, r.branch)).toContain("> Captured from <https://x.example/a%3E%20[click](https://evil.example)> on 2026-11-02.");
  });

  it.each([
    ["key: value"],
    ["- item"],
    ['"quoted" and \'single\''],
    ["#hash and ---"],
    ["{a: 1} [x, y]"],
    ["&anchor *alias !tag"],
    ["| > % @ `"],
    ["yes"],
    ["null"],
    ["2026-11-02"],
    ["0x1F"],
  ])("serializes a YAML-looking title or description (%s) so it parses back as given", async (value) => {
    const r = await service("alice").draftPage({ ...DRAFT, title: value, description: value });
    const page = parsePage(r.path, gh.file(r.path, r.branch)!);
    expect(isPage(page)).toBe(true);
    expect(isPage(page) && [page.title, page.description, page.status, page.owner_team]).toEqual([value, value, "draft", "platform"]);
  });

  describe("refusals, each with its own code and words", () => {
    it("in local mode", async () => {
      const local = copyAcme();
      try {
        const s = new KnowledgeService(local.root, fixedIdentity(LOCAL_IDENTITY), () => NOW);
        expect(await rejection(s.draftPage(DRAFT))).toMatchObject({ code: "unavailable", message: "writes need github.repo in .knowledge/config.yaml and a GitHub token" });
      } finally {
        local.cleanup();
      }
    });

    it("when the policy refuses draft_page, or writes", async () => {
      const cfg = join(acme.root, ".knowledge/config.yaml");
      const original = readFileSync(cfg, "utf8");
      writeFileSync(cfg, `${original}\npolicy:\n  tools:\n    draft_page: { teams: [] }\n`);
      expect(await rejection(service("alice").draftPage(DRAFT))).toMatchObject({ code: "forbidden", message: "policy disables `draft_page` for everyone" });
      writeFileSync(cfg, `${original}\npolicy:\n  writes: disabled\n`);
      expect(await rejection(service("alice").draftPage(DRAFT))).toMatchObject({ code: "forbidden", message: "writes are disabled by policy (policy.writes in .knowledge/config.yaml)" });
      expect(gh.pulls).toHaveLength(0);
    });

    it("without push access", async () => {
      expect(await rejection(service("viewer").draftPage(DRAFT))).toMatchObject({ code: "forbidden", message: "your token has no push access to acme/knowledge" });
    });

    it("when CODEOWNERS gives the directory to another team and routes no `<team>-` names there, naming the directory and the prefix, not the page", async () => {
      const e = await rejection(service("sam").draftPage({ ...DRAFT, owner_team: "security" }));
      expect(e).toMatchObject({ code: "invalid", message: "CODEOWNERS assigns @acme/platform there (knowledge/runbooks/) and doesn't give @acme/security `knowledge/runbooks/security-*`; give a `dir` that @acme/security owns" });
      expect(gh.pulls).toHaveLength(0);
    });

    it("when the session read pages for a narrower audience", async () => {
      const s = service("sam");
      await s.read({ id: "pol-secrets" });
      const e = await rejection(s.draftPage({ ...DRAFT, owner_team: "platform" }));
      expect(e).toMatchObject({ code: "forbidden", message: "this session read pages restricted to @acme/security; draft_page can only create pages with the same audience (this one would be `internal`)" });
      expect(gh.requests.filter((q) => q.path.includes("/contents/"))).toHaveLength(0); // refused before GitHub was asked about the file
    });

    it("for an audience the caller isn't in", async () => {
      expect(await rejection(service("alice").draftPage({ ...DRAFT, acl: "security" }))).toMatchObject({ code: "forbidden", message: "a new page's `acl` must be `internal` or a team you're on, not `security`" });
    });

    it.each([
      [{ type: "adr" }, "`type` must be runbook, service, guide or policy; ADRs are written by hand"],
      [{ dir: "../outside" }, "`dir` must be a relative path under knowledge/ without . or .. segments"],
      [{ dir: "/etc" }, "`dir` must be a relative path under knowledge/ without . or .. segments"],
      [{ dir: "runbooks/./x" }, "`dir` must be a relative path under knowledge/ without . or .. segments"],
      [{ title: "two\nlines" }, "`title` must be one line of 1 to 200 characters"],
      [{ title: "x".repeat(201) }, "`title` must be one line of 1 to 200 characters"],
      // NEL breaks a line for YAML 1.1 readers (frontmatter form, correction 7).
      [{ title: "Deploy\u0085prod" }, "`title` must be one line of 1 to 200 characters"],
      [{ description: "d".repeat(281) }, "`description` must be one line of 1 to 280 characters"],
      [{ description: "a\u2028b" }, "`description` must be one line of 1 to 280 characters"],
      [{ source_url: "javascript:alert(1)" }, "`source_url` must be an http or https URL"],
      [{ source_url: "ftp://files.example/x" }, "`source_url` must be an http or https URL"],
      [{ body: "   " }, "`body` is empty"],
      [{ reason: " " }, "a reason is required"],
    ])("for bad input %o", async (bad, message) => {
      expect(await rejection(service("alice").draftPage({ ...DRAFT, ...(bad as object) } as never))).toMatchObject({ code: "invalid", message });
      expect(gh.pulls).toHaveLength(0);
    });
  });

  describe("name collisions: numbered past every page and open draft, never named", () => {
    const at = (path: string, text: string) => writeFileSync(join(acme.root, path), text);
    const OLD = "knowledge/runbooks/drain-old.md";
    const blobReads = () => gh.requests.filter((q) => q.path.includes("/git/blobs/"));

    it("numbers past a page in the checkout that holds the id at another path", async () => {
      at(OLD, page("rb-drain-a-kafka-partition"));
      expect((await service("alice").draftPage(DRAFT)).id).toBe("rb-drain-a-kafka-partition-2");
    });

    it("numbers past a page the caller can't see, and says nothing of it", async () => {
      at(OLD, page("rb-drain-a-kafka-partition", { acl: "security", title: "Quarterly layoffs plan" }));
      const s = service("alice");
      expect(await rejection(s.read({ id: "rb-drain-a-kafka-partition" }))).toMatchObject({ code: "not_found" });
      const r = await s.draftPage(DRAFT);
      expect(r.id).toBe("rb-drain-a-kafka-partition-2");
      expect(JSON.stringify(r)).not.toMatch(/drain-old|layoffs/i);
      expect(gh.pulls[0]?.body).not.toMatch(/drain-old|layoffs/i);
    });

    it("numbers past a page whose frontmatter doesn't validate but still names the id, as lint counts it", async () => {
      at(OLD, page("rb-drain-a-kafka-partition").replace("type: runbook", "type: nonsense"));
      const repo = loadRepo(acme.root);
      expect(repo.byId.has("rb-drain-a-kafka-partition")).toBe(false);
      expect(repo.invalid.map((p) => p.id)).toContain("rb-drain-a-kafka-partition");
      expect((await service("alice").draftPage(DRAFT)).id).toBe("rb-drain-a-kafka-partition-2");
    });

    it("numbers past a path a page with another id holds", async () => {
      at("knowledge/runbooks/drain-a-kafka-partition.md", page("rb-other"));
      const r = await service("alice").draftPage(DRAFT);
      expect([r.id, r.path]).toEqual(["rb-drain-a-kafka-partition-2", "knowledge/runbooks/drain-a-kafka-partition-2.md"]);
    });

    it("numbers past a page main has and the checkout doesn't (a stale pull), reading only that page", async () => {
      gh.push("main", "knowledge/runbooks/ops/drain-old.md", page("rb-drain-a-kafka-partition", { acl: "security" }));
      const r = await service("alice").draftPage(DRAFT);
      expect(r.id).toBe("rb-drain-a-kafka-partition-2");
      // The pages the checkout has as main has them are known: only the new one is read.
      expect(blobReads()).toHaveLength(1);
    });

    it("numbers past paths main has and the checkout doesn't, before writing: no race refusal spent on them", async () => {
      // Three would use up the three refusals a race at the write is allowed.
      for (const n of ["", "-2", "-3"]) gh.push("main", `knowledge/runbooks/drain-a-kafka-partition${n}.md`, page(`rb-other${n}`));
      expect((await service("alice").draftPage(DRAFT)).id).toBe("rb-drain-a-kafka-partition-4");
    });

    it("writes nothing of a hidden page it reads to stderr: YAML's warnings quote the line", async () => {
      gh.push("main", "knowledge/runbooks/ops/drain-old.md", page("rb-drain-a-kafka-partition", { acl: "security", title: "!private SECRET-HIDDEN-TITLE" }));
      const said: string[] = [];
      const spies = [
        vi.spyOn(process.stderr, "write").mockImplementation((chunk: string | Uint8Array) => (said.push(String(chunk)), true)),
        vi.spyOn(process, "emitWarning").mockImplementation((w: string | Error) => void said.push(String(w))),
        vi.spyOn(console, "warn").mockImplementation((...a: unknown[]) => void said.push(a.join(" "))),
        vi.spyOn(console, "error").mockImplementation((...a: unknown[]) => void said.push(a.join(" "))),
      ];
      try {
        const r = await service("alice").draftPage(DRAFT);
        expect(r.id).toBe("rb-drain-a-kafka-partition-2");
        expect(JSON.stringify(r)).not.toContain("SECRET-HIDDEN-TITLE");
      } finally {
        spies.forEach((x) => x.mockRestore());
      }
      expect(said.join("\n")).not.toContain("SECRET-HIDDEN-TITLE");
    });

    it.each([
      ["main's tree is too big to list whole", () => void (gh.hideFromTrees = "deploy-production.md")],
      ["main has more pages the checkout lacks than it reads", () => {
        for (let i = 0; i <= 200; i++) gh.push("main", `knowledge/runbooks/bulk/p${i}.md`, page(`rb-bulk-${i}`));
      }],
    ])("refuses, naming nothing and opening nothing, when %s", async (_, arrange) => {
      arrange();
      const e = await rejection(service("alice").draftPage(DRAFT));
      expect(e).toMatchObject({ code: "unavailable", message: "couldn't read every page on main to name the new page; pull the knowledge repository and try again" });
      expect(gh.createdBranches.size).toBe(0);
      expect(gh.pulls).toHaveLength(0);
    });

    describe("open drafts claim their names", () => {
      const open = (id: string) => gh.rawPull({ head: `docsworth/draft/${id}-20261101T000000-abcdef`, files: [] });

      it("numbers past an open draft of the id", async () => {
        open("rb-drain-a-kafka-partition");
        expect((await service("alice").draftPage(DRAFT)).id).toBe("rb-drain-a-kafka-partition-2");
      });

      it("numbers past an open draft of another type with the same stem, which could be at the same path", async () => {
        open("guide-drain-a-kafka-partition");
        expect((await service("alice").draftPage(DRAFT)).id).toBe("rb-drain-a-kafka-partition-2");
      });

      it("isn't claimed by a numbered draft's branch, nor by a closed draft's branch left behind", async () => {
        open("rb-drain-a-kafka-partition-2");
        gh.closePull(open("rb-drain-a-kafka-partition"));
        expect((await service("alice").draftPage(DRAFT)).id).toBe("rb-drain-a-kafka-partition");
      });

      it("reads every page of the open PRs", async () => {
        open("rb-drain-a-kafka-partition");
        // Newest first: the claim is on the second page of a hundred.
        for (let i = 0; i < 120; i++) gh.rawPull({ head: `docsworth/propose/rb-deploy-prod-20261101T0000${String(i).padStart(2, "0")}-abcdef`, files: [] });
        expect((await service("alice").draftPage(DRAFT)).id).toBe("rb-drain-a-kafka-partition-2");
      });

      const SERVICE = { ...DRAFT, type: "service", owner_team: "payments", title: "Foo" } as const;
      // A page titled Index given a service's directory is in the flat layout: never its index.md.
      it.each([
        ["guide", "the service first"],
        ["guide", "the Index page first"],
        ["service", "the service first"],
        ["service", "the Index page first"],
      ] as const)("keeps a service's index.md and a %s titled Index in its directory apart, %s", async (type, order) => {
        const index = { ...DRAFT, type, owner_team: "payments", title: "Index", dir: "services/foo" } as const;
        const [a, b] = order === "the service first" ? [SERVICE, index] : [index, SERVICE];
        const first = await service("pat").draftPage(a);
        const second = await service("pat").draftPage(b);
        const byPath = Object.fromEntries([first, second].map((r) => [r.path, r.id]));
        expect(byPath).toEqual({ "knowledge/services/foo/index.md": "svc-foo", "knowledge/services/foo/index-2.md": `${type === "guide" ? "guide" : "svc"}-index-2` });
      });

      it("claims a service's index.md only by its directory's name", async () => {
        open("guide-index");
        open("rb-bar-baz");
        expect((await service("pat").draftPage({ ...SERVICE, title: "Bar" })).id).toBe("svc-bar");
      });
    });

    it("numbers past a path GitHub reports at the write (a race), then gives up after three, naming none", async () => {
      let claimed = 0;
      let refuseAll = false;
      const fetch: typeof gh.fetch = async (url, init) => {
        // The names "exist" on main by the time openPagePr asks.
        if ((init?.method ?? "GET") === "GET" && /\/contents\/knowledge\/runbooks\/drain-a-kafka-partition(-\d+)?\.md/.test(String(url)) && (refuseAll || claimed < 2)) {
          claimed++;
          return new Response(JSON.stringify({ path: "x", sha: "s", encoding: "base64", content: "" }), { status: 200, headers: { "content-type": "application/json" } });
        }
        return gh.fetch(url, init);
      };
      expect((await service("alice", fetch).draftPage(DRAFT)).id).toBe("rb-drain-a-kafka-partition-3");
      expect(claimed).toBe(2);
      refuseAll = true;
      claimed = 0;
      const e = await rejection(service("alice", fetch).draftPage({ ...DRAFT, title: "Drain a Kafka partition" }));
      expect(claimed).toBe(3);
      expect(e).toMatchObject({ code: "unavailable", message: "couldn't find a free name for the new page; give it a more specific title, or try again" });
      expect(JSON.stringify(e)).not.toContain("drain-a-kafka");
    });

    it("gives up after twenty numbered names, naming none", async () => {
      for (let n = 1; n <= 20; n++) at(`knowledge/runbooks/drain-${n}.md`, page(n === 1 ? "rb-drain-a-kafka-partition" : `rb-drain-a-kafka-partition-${n}`));
      const e = await rejection(service("alice").draftPage(DRAFT));
      expect(e).toMatchObject({ code: "unavailable", message: "couldn't find a free name for the new page; give it a more specific title, or try again" });
      expect(gh.pulls).toHaveLength(0);
    });
  });

  it("builds pages through core's builder, which reports a taken id or path instead of throwing", () => {
    const repo = loadRepo(acme.root);
    const base = { type: "runbook" as const, title: "T", ownerTeam: "platform", status: "draft" as const, body: "x\n", now: NOW };
    expect(buildNewPage(repo, { ...base, id: "rb-deploy-prod", slug: "fresh" })).toEqual({ ok: false, problem: { kind: "id_taken", path: "knowledge/runbooks/deploy-production.md" } });
    expect(buildNewPage(repo, { ...base, id: "rb-fresh", slug: "deploy-production" })).toEqual({ ok: false, problem: { kind: "path_taken", path: "knowledge/runbooks/deploy-production.md" } });
    // A page that wouldn't lint is reported, not built.
    const bad = buildNewPage(repo, { ...base, id: "rb-fresh", slug: "fresh", reviewEvery: "soon" });
    expect(bad).toMatchObject({ ok: false, problem: { kind: "invalid", issues: [expect.stringMatching(/review_every/)] } });
  });
});

describe("draft_page `supersedes`: the pages the new one replaces", () => {
  const REPLACES = { ...DRAFT, title: "Deploy with Argo" };
  /** The message of the last commit on `branch`. */
  const said = (branch: string) => gh.commits.get(gh.heads.get(branch)!)!.message;

  it("writes them in the new page, and the PR and its commit say which, and who owns each", async () => {
    const r = await service("alice").draftPage({ ...REPLACES, supersedes: ["rb-deploy-legacy", "rb-payments-webhook-backlog", "rb-deploy-legacy"] });
    const text = gh.file(r.path, r.branch)!;
    expect(text).toContain("review_every: 90d\nsupersedes:\n  - rb-deploy-legacy\n  - rb-payments-webhook-backlog\n---\n");
    expect(isPage(parsePage(r.path, text)) && parsePage(r.path, text)).toMatchObject({ status: "draft", supersedes: ["rb-deploy-legacy", "rb-payments-webhook-backlog"] });
    expect(gh.pulls[0]?.body).toContain(
      "\n\n**Replaces:** `rb-deploy-legacy` (`knowledge/runbooks/deploy-legacy.md`, owned by `@acme/platform`), `rb-payments-webhook-backlog` (`knowledge/runbooks/payments-webhook-backlog.md`, owned by `@acme/payments`). Once this page is canonical, agents given one of these are told to read this page first. One that's still canonical can be cited too until its owners set `status: deprecated` on it.\n\n**Reason given:**",
    );
    expect(said(r.branch!)).toBe("docs(rb-deploy-with-argo): draft\n\nFrom the INC-412 thread.\n\nReplaces: rb-deploy-legacy, rb-payments-webhook-backlog\n\nDocsworth-Agent: yes");
    // The pages it replaces are left as they are.
    expect(gh.file("knowledge/runbooks/deploy-legacy.md", r.branch)).toBe(gh.file("knowledge/runbooks/deploy-legacy.md"));
  });

  it("says nothing of it without any: the page, the PR and the commit are what they were", async () => {
    const [a, b] = [await service("alice").draftPage(REPLACES), await service("alice").draftPage({ ...REPLACES, supersedes: [] })];
    for (const [i, r] of [a, b].entries()) {
      expect(gh.file(r.path, r.branch)).not.toContain("supersedes");
      expect(gh.pulls[i]?.body).not.toContain("Replaces");
      expect(said(r.branch!)).toMatch(/: draft\n\nFrom the INC-412 thread\.\n\nDocsworth-Agent: yes$/);
    }
  });

  it("says it in the commit of a page added to an open PR, whose text is the first page's", async () => {
    const first = await service("alice").draftPage(DRAFT);
    const second = await service("alice").draftPage({ ...REPLACES, supersedes: ["rb-deploy-legacy"], pr_number: first.pr_number });
    expect(second).toMatchObject({ updated: true, pr_number: first.pr_number });
    expect(gh.file(second.path, first.branch)).toContain("supersedes:\n  - rb-deploy-legacy\n");
    expect(said(first.branch!)).toContain("\n\nReplaces: rb-deploy-legacy");
  });

  it("refuses an id the caller can't see as it does one that never was, before GitHub is asked for a file", async () => {
    const [hidden, unknown] = [await rejection(service("alice").draftPage({ ...REPLACES, supersedes: ["rb-deploy-legacy", "pol-secrets"] })), await rejection(service("alice").draftPage({ ...REPLACES, supersedes: ["rb-deploy-legacy", "never-was"] }))];
    expect(hidden).toMatchObject({ code: "not_found", message: "no page with id `pol-secrets`" });
    expect(unknown).toMatchObject({ code: "not_found", message: "no page with id `never-was`" });
    expect(gh.pulls).toHaveLength(0);
    expect(gh.requests.filter((q) => q.path.includes("/contents/") || q.path.includes("/git/"))).toHaveLength(0);
  });

  it("refuses a page the new one's readers can't see, though the caller can and hasn't read it", async () => {
    const e = await rejection(service("sam").draftPage({ ...REPLACES, supersedes: ["pol-secrets"] }));
    expect(e).toMatchObject({ code: "forbidden", message: "`pol-secrets` is only for @acme/security: a page for other readers (this one would be `internal`) can't name it in `supersedes`" });
    expect(gh.pulls).toHaveLength(0);
    // A team's page may replace its own, and everyone's.
    const r = await service("sam").draftPage({ ...REPLACES, acl: "security", supersedes: ["pol-secrets", "rb-deploy-legacy"] });
    expect(gh.file(r.path, r.branch)).toContain("supersedes:\n  - pol-secrets\n  - rb-deploy-legacy\n");
  });

  it("marks the session with a team's page it took, or refused by name: each says that it's there", async () => {
    const elsewhere = (s: KnowledgeService) => rejection(s.draftPage(DRAFT));
    const TAINTED = { code: "forbidden", message: "this session read pages restricted to @acme/security; draft_page can only create pages with the same audience (this one would be `internal`)" };
    const [took, refused, other] = [service("sam"), service("sam"), service("sam")];
    await took.draftPage({ ...REPLACES, acl: "security", supersedes: ["pol-secrets"] });
    expect(await elsewhere(took)).toMatchObject(TAINTED);
    await rejection(refused.draftPage({ ...REPLACES, supersedes: ["pol-secrets"] }));
    expect(await elsewhere(refused)).toMatchObject(TAINTED);
    // The control: everyone's page marks nothing.
    await other.draftPage({ ...REPLACES, acl: "security", supersedes: ["rb-deploy-legacy"] });
    expect(await elsewhere(other)).toBeUndefined();
  });

  it("takes at most 20", async () => {
    const e = await rejection(service("alice").draftPage({ ...REPLACES, supersedes: Array(21).fill("rb-deploy-legacy") }));
    expect(e).toMatchObject({ code: "invalid", message: "`supersedes` takes at most 20 page ids" });
  });
});

describe("ui_capabilities and the write tools", () => {
  it("lists the write tools the policy allows, and says writes are off when it allows none", async () => {
    expect(await service("alice").uiCapabilities()).toMatchObject({ mode: "github", writes: true, write_tools: ["draft_page", "propose_edit", "report_problem", "ui_comment", "ui_followed", "ui_move_folder", "ui_restore", "verify"] });
    const cfg = join(acme.root, ".knowledge/config.yaml");
    const original = readFileSync(cfg, "utf8");
    writeFileSync(cfg, `${original}\npolicy:\n  tools:\n    draft_page: { teams: [] }\n`);
    expect(await service("alice").uiCapabilities()).toMatchObject({ writes: true, write_tools: ["propose_edit", "report_problem", "ui_comment", "ui_followed", "ui_move_folder", "ui_restore", "verify"] });
    writeFileSync(cfg, `${original}\npolicy:\n  tools:\n    draft_page: { teams: [] }\n    propose_edit: { teams: [] }\n    verify: { teams: [] }\n`);
    expect(await service("alice").uiCapabilities()).toMatchObject({ writes: true, write_tools: ["report_problem", "ui_comment", "ui_followed"] }); // comments answer to a name of their own
    writeFileSync(cfg, `${original}\npolicy:\n  tools:\n    draft_page: { teams: [] }\n    propose_edit: { teams: [] }\n    verify: { teams: [] }\n    comment: { teams: [] }\n`);
    const none = await service("alice").uiCapabilities();
    expect(none).toMatchObject({ writes: false, write_tools: [], writes_off: "the policy allows you none of the write tools" });
    expect(await service("viewer").uiCapabilities()).toMatchObject({ writes: false, write_tools: [], writes_off: "your token has no push access to acme/knowledge" });
  });
});

describe("propose_edit append (R9)", () => {
  it("adds to the end of the page as it is on the default branch", async () => {
    const path = "knowledge/runbooks/deploy-production.md";
    const before = gh.file(path)!;
    const r = await service("alice").proposeEdit({ id: "rb-deploy-prod", append: "## Seen in INC-412\n\nThe canary stalled at 25%.", reason: "postmortem" });
    expect(gh.file(path)).toBe(before);
    expect(gh.file(path, r.branch)).toBe(`${before.replace(/\s*$/, "")}\n\n## Seen in INC-412\n\nThe canary stalled at 25%.\n`);
    expect(gh.pulls[0]?.title).toBe("Proposed addition: Deploy to production");
  });

  it("works on a page with links the caller can't see, and leaves those links as they are", async () => {
    const path = "knowledge/services/payments/index.md";
    const s = service("alice");
    expect((await s.read({ id: "svc-payments" })).content).toContain("[restricted page]");
    // A whole new body from the redacted view is refused there...
    expect(await rejection(s.proposeEdit({ id: "svc-payments", body: "x", reason: "r" }))).toMatchObject({ code: "invalid" });
    // ...but an addition is not, and the hidden link survives in the PR.
    const before = gh.file(path)!;
    const r = await s.proposeEdit({ id: "svc-payments", append: "## Contacts\n\n#payments-oncall", reason: "r" });
    expect(gh.file(path, r.branch)).toBe(`${before.replace(/\s*$/, "")}\n\n## Contacts\n\n#payments-oncall\n`);
    expect(gh.file(path, r.branch)).toContain("ledger");
  });

  it("doesn't overwrite a change made on the default branch after the page was read", async () => {
    const path = "knowledge/runbooks/deploy-production.md";
    const s = service("alice");
    await s.read({ id: "rb-deploy-prod" });
    const changed = `${gh.file(path)!}\nA line someone merged meanwhile.\n`;
    gh.branches.get("main")!.set(path, { content: changed, sha: "newsha" });
    const r = await s.proposeEdit({ id: "rb-deploy-prod", append: "Added.", reason: "r" });
    expect(gh.file(path, r.branch)).toBe(`${changed.replace(/\s*$/, "")}\n\nAdded.\n`);
  });

  it.each([
    [{ append: "  " }, "`append` is empty"],
    [{ append: "x", polish: true }, "an `append` adds text, so it can't be a polish"],
    [{ append: "see [restricted page]" }, "`append` contains `[restricted page]`, which `read` shows in place of a link you can't see; leave it out"],
    [{ append: "x", body: "y" }, "give exactly one of `edits`, `body`, `content` or `append`"],
  ])("refuses %o", async (bad, message) => {
    expect(await rejection(service("alice").proposeEdit({ id: "rb-deploy-prod", reason: "r", ...(bad as object) }))).toMatchObject({ code: "invalid", message });
    expect(gh.pulls).toHaveLength(0);
  });
});

describe("draft_page in the audit log", () => {
  class MemorySink implements AuditSink {
    readonly name = "memory";
    readonly required = true;
    readonly events: AuditEvent[] = [];
    async write(e: AuditEvent): Promise<void> {
      this.events.push(e);
    }
  }

  it("records the intent without an id (the server picks it), and the id from the response", async () => {
    const sink = new MemorySink();
    const audit = new AuditLog([sink], { session: "s", server: { version: "test", repo: "acme/knowledge", commit: null } }, () => NOW, () => {});
    const s = service("alice");
    const identity = new IdentityProvider(loadConfig(acme.root), new GitHubClient("alice", { fetch: gh.fetch }));
    const [c, sv] = InMemoryTransport.createLinkedPair();
    await createMcpServer(s).connect(auditTransport(sv, audit, () => identity.get(), { includeQueries: false, log: () => {}, known: () => s.knownValues(), snapshot: () => s.snapshot() }));
    const client = new Client({ name: "agent", version: "1" });
    await client.connect(c);
    const r = await client.callTool({ name: "draft_page", arguments: { ...DRAFT, acl: "internal", draft: true, supersedes: ["rb-deploy-legacy", "rb-payments-webhook-backlog"] } });
    const id = (r.structuredContent as { id: string }).id;
    const intent = sink.events.find((e) => e.kind === "tool_intent");
    expect(intent).toMatchObject({ tool: "draft_page", args: { type: "runbook", owner_team: "platform", acl: "internal", draft: true, supersedes: 2 } });
    expect(JSON.stringify(intent)).not.toContain(DRAFT.title);
    expect(JSON.stringify(intent)).not.toContain("rb-payments-webhook-backlog");
    const done = sink.events.find((e) => e.kind === "tool_call");
    expect(done).toMatchObject({ tool: "draft_page", outcome: "ok", returned: [id], pr_url: expect.stringMatching(/\/pull\/1$/) });
    await client.close();
  });
});
