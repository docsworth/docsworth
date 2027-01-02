import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { Identity } from "../src/core/acl.js";
import { loadConfig } from "../src/core/config.js";
import { GIT, type GitRunner } from "../src/core/git.js";
import { GitHubClient } from "../src/core/github.js";
import { IdentityProvider, LOCAL_IDENTITY } from "../src/core/identity.js";
import { createMcpServer } from "../src/core/mcp/server.js";
import { KnowledgeService, MERGES_READ } from "../src/core/service.js";
import { isAccount, type TeamWrites } from "../src/core/team/writes.js";
import { TOOLS } from "../src/core/tool-registry.js";
import { FakeGitHub } from "./fake-github.js";
import { gitAt, gitIn } from "./git-fixture.js";
import { acmeOnGitHub, copyAcme, DEFAULT_CODEOWNERS, DEFAULT_CONFIG, fixedIdentity, NOW, page } from "./helpers.js";
import { png } from "./image-fixtures.js";

// Who wrote it: what a write's commit and pull request say of an agent, by the session it came
// through, and what a page's history then tells its readers, a yes or nothing.

const cleanups: (() => void)[] = [];
afterEach(() => cleanups.splice(0).forEach((c) => c()));

const YES = "Docsworth-Agent: yes";
const DEPLOY = "knowledge/deploy.md";
const deploy = (body: string, fm: Record<string, unknown> = {}) => page({ id: "deploy", title: "Deploy", ...fm }, `# Deploy\n\n${body}\n`);
const SAM: Identity = { mode: "github", login: "sam", teams: new Set(["security"]), repoAccess: true, canWrite: true };

function kb() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "docsworth-agent-text-")));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const g = gitAt(root);
  g.write({ ".knowledge/config.yaml": DEFAULT_CONFIG, CODEOWNERS: DEFAULT_CODEOWNERS, [DEPLOY]: deploy("v1") });
  g.commit("2026-07-01", "Start", "Zed");
  return g;
}
const reader = (root: string, who: Identity = LOCAL_IDENTITY, team?: TeamWrites) => new KnowledgeService(root, fixedIdentity(who), () => NOW, undefined, team);
/** What the newest change says of an agent: in the byline, then in the list. */
async function said(root: string, s = reader(root)) {
  const [b, h] = [await s.uiByline({ id: "deploy" }), await s.uiHistory({ id: "deploy" })];
  expect(JSON.stringify([b, h])).not.toMatch(/SUBJECT|Docsworth-Agent|@anthropic|noreply/);
  return [(b as { changed: { agent?: true } }).changed.agent, h.commits![0]!.agent];
}

describe("a page's history", () => {
  // As GitHub writes a squash of several commits: each message in turn, and only the co-authors gathered at the end.
  const SQUASH = `SUBJECT (#7)\n\n* docs(deploy): proposed edit\n\nWhy.\n\n${YES}\nCo-authored-by: ana <7+ana@users.noreply.github.com>\n\n* docs(deploy): proposed edit\n\nBy hand.\n\n---------\n\nCo-authored-by: ana <7+ana@users.noreply.github.com>`;

  it.each([
    ["the trailer", `SUBJECT\n\nWhy.\n\n${YES}`],
    ["the trailer beside a person's credit", `SUBJECT\n\nWhy.\n\n${YES}\nCo-authored-by: ana <7+ana@users.noreply.github.com>`],
    ["a squash of several commits", SQUASH],
    ["a message a browser sent, with carriage returns", `SUBJECT\r\n\r\n${YES}\r\n\r\nCo-authored-by: ana <7+ana@users.noreply.github.com>`],
    ["Claude Code", "SUBJECT\n\nCo-Authored-By: Claude Opus 5.6 <noreply@anthropic.com>"],
    ["Codex", "SUBJECT\n\nCo-authored-by: Codex <noreply@openai.com>"],
    ["Cursor", "SUBJECT\n\nCo-authored-by: Cursor <cursoragent@cursor.com>"],
    ["Copilot", "SUBJECT\n\nCo-authored-by: Copilot <223556219+Copilot@users.noreply.github.com>"],
  ])("says an agent wrote a change, by %s", async (_by, message) => {
    const g = kb();
    g.write({ [DEPLOY]: deploy("v2") });
    g.commit("2026-08-01", message, "Ana");
    expect(await said(g.root)).toEqual([true, true]);
    // The version before it doesn't.
    expect((await reader(g.root).uiHistory({ id: "deploy" })).commits![1]).toEqual({ sha: expect.any(String), date: "2026-07-01", author: "Zed" });
  });

  it("says it of a commit whose author is an agent", async () => {
    const g = kb();
    g.write({ [DEPLOY]: deploy("v2") });
    g.commit("2026-08-01", "SUBJECT", "copilot-swe-agent[bot]", "198982749+Copilot@users.noreply.github.com");
    expect(await said(g.root)).toEqual([true, true]);
  });

  it.each([
    ["nothing says so", "SUBJECT\n\nWhy."],
    ["it says no", "SUBJECT\n\nDocsworth-Agent: no"],
    ["the words are in a sentence", `SUBJECT\n\nEach commit ends with ${YES}\nand ${YES} is a trailer.`],
    ["the address is another's", "SUBJECT\n\nCo-authored-by: Ana <noreply@anthropic.com.example>\nCo-authored-by: Bo <noreply@anthropic.com> and others\nReviewed-by: Claude <noreply@anthropic.com>"],
    ["its dots are other letters", "SUBJECT\n\nCo-authored-by: Ana <cursoragent@cursorXcom>"],
    ["VS Code wrote Copilot's name under a person's commit", "SUBJECT\n\nCo-authored-by: Copilot <copilot@github.com>"],
  ])("says nothing where %s", async (_why, message) => {
    const g = kb();
    g.write({ [DEPLOY]: deploy("v2") });
    g.commit("2026-08-01", message, "Ana");
    expect(await said(g.root)).toEqual([undefined, undefined]);
    expect(Object.keys((await reader(g.root).uiHistory({ id: "deploy" })).commits![0]!)).toEqual(["sha", "date", "author"]);
  });

  it("says it of a merge by what the merge brought, in the byline, the list and that version", async () => {
    const g = kb();
    const merged = (n: number, message: string, merge = "SUBJECT") => {
      g.git(["checkout", "-q", "-b", `b${n}`]);
      g.write({ [DEPLOY]: deploy(`v${n}`) });
      g.commit(`2026-08-${10 + n}`, message, "Wen");
      g.git(["checkout", "-q", "main"]);
      const at = `2026-08-${10 + n}T13:00:00Z`;
      g.git(["merge", "-q", "--no-ff", "-m", merge, `b${n}`], { GIT_AUTHOR_NAME: "Mel", GIT_COMMITTER_NAME: "Mel", GIT_AUTHOR_DATE: at, GIT_COMMITTER_DATE: at });
      return g.git(["rev-parse", "HEAD"]).trim();
    };
    const agents = merged(2, `docs\n\n${YES}`);
    expect(await said(g.root)).toEqual([true, true]);
    expect(await reader(g.root).uiHistory({ id: "deploy", at: agents })).toHaveProperty("commit", { sha: agents, date: "2026-08-12", author: "Mel", merged: true, agent: true });
    merged(3, "by hand", `SUBJECT\n\n${YES}`); // merged by an agent, and written by a person
    expect(await said(g.root)).toEqual([undefined, undefined]);
  });

  it("reads what a bounded number of the newest merges brought: one before them says nothing", async () => {
    const g = kb();
    // Merges of an agent's change each, all made by one git: a commit, then its merge, whose first parent is the merge before.
    const text = (n: number) => deploy(`v${n}`);
    const commit = (branch: string, n: number, message: string, parents: string) =>
      `commit refs/heads/${branch}\nmark :${n}\nauthor Wen <w@example.com> ${1_786_000_000 + n * 60} +0000\ncommitter Wen <w@example.com> ${1_786_000_000 + n * 60} +0000\ndata ${Buffer.byteLength(message)}\n${message}\n${parents}M 100644 inline ${DEPLOY}\ndata ${Buffer.byteLength(text(n - (n % 2)))}\n${text(n - (n % 2))}\n`;
    let [stream, tip] = ["", "refs/heads/main^0"];
    for (let i = 1; i <= MERGES_READ + 1; i++) {
      stream += commit("b", 2 * i, YES, `from ${tip}\n`) + commit("main", 2 * i + 1, YES, `from ${tip}\nmerge :${2 * i}\n`);
      tip = `:${2 * i + 1}`;
    }
    g.git(["fast-import", "--quiet"], {}, stream);
    g.git(["reset", "-q", "--hard"]);
    const { commits } = await reader(g.root).uiHistory({ id: "deploy" });
    expect(commits!.map((c) => c.agent)).toEqual([...Array(MERGES_READ).fill(true), undefined, undefined]);
  });

  it("doesn't say it of a branch's version its reader can't see", async () => {
    const g = kb();
    g.git(["checkout", "-q", "-b", "secret"]);
    g.write({ [DEPLOY]: deploy("hidden", { acl: "security" }) });
    g.commit("2026-08-10", `s\n\n${YES}`, "Mallory");
    g.write({ [DEPLOY]: deploy("v3") });
    g.commit("2026-08-11", "s", "Wen");
    g.git(["checkout", "-q", "main"]);
    g.git(["merge", "-q", "--no-ff", "-m", "Merge", "secret"], { GIT_AUTHOR_NAME: "Mel", GIT_COMMITTER_NAME: "Mel" });
    for (const s of [reader(g.root), reader(g.root, SAM)]) expect(await said(g.root, s)).toEqual([undefined, undefined]);
  });

  describe("after a change that left the text as it was", () => {
    const verified = (body: string, on: string) => deploy(body, { last_verified: on });
    const BY_AGENT = `SUBJECT\n\n${YES}`;
    const byline = async (root: string, s = reader(root)) => (await s.uiByline({ id: "deploy" })) as { changed: { date: string; agent?: true }; text_by_agent?: string };
    /** `n` commits of `files`, one a day from 2026-08-01, each with its message; then the byline. */
    const after = async (...steps: [text: string, message: string][]) => {
      const g = kb();
      for (const [i, [text, message]] of steps.entries()) {
        g.write({ [DEPLOY]: text });
        g.commit(`2026-08-0${i + 1}`, message, "Ana");
      }
      return byline(g.root);
    };

    it("the byline says when an agent wrote the text, whatever changed round it since", async () => {
      const b = await after([deploy("v2"), BY_AGENT], [verified("v2", "2026-08-02"), "verify"], [deploy("v2", { last_verified: "2026-08-02", owner_team: "devex" }), "a new owner"]);
      expect(b).toMatchObject({ changed: { date: "2026-08-03" }, text_by_agent: "2026-08-01" });
      expect(b.changed).not.toHaveProperty("agent");
    });

    it.each<[string, [string, string][]]>([
      ["the last change altered the text", [[deploy("v2"), BY_AGENT], [deploy("v3"), "by hand"]]],
      ["the last change says it itself, of the text or not", [[deploy("v2"), BY_AGENT], [verified("v2", "2026-08-02"), BY_AGENT]]],
      ["a person wrote the text, and an agent only what's round it", [[deploy("v2"), "by hand"], [verified("v2", "2026-08-02"), BY_AGENT], [verified("v2", "2026-08-03"), "verify"]]],
      ["a person wrote over an agent's text", [[deploy("v2"), BY_AGENT], [deploy("v3"), "by hand"], [verified("v3", "2026-08-03"), "verify"]]],
    ])("says nothing where %s", async (_where, steps) => expect(await after(...steps)).not.toHaveProperty("text_by_agent"));

    it("says it of a page an agent drafted, and not of one it only moved", async () => {
      const g = kb();
      g.write({ "knowledge/new.md": page({ id: "new", title: "New", status: "draft" }, "# New\n") });
      g.commit("2026-08-01", BY_AGENT, "Ana");
      g.write({ "knowledge/new.md": page({ id: "new", title: "New" }, "# New\n") });
      g.commit("2026-08-02", "verify", "Ana");
      expect(await reader(g.root).uiByline({ id: "new" })).toMatchObject({ created: "2026-08-01", text_by_agent: "2026-08-01" });
      g.remove(DEPLOY);
      g.write({ "knowledge/moved/deploy.md": deploy("v1") });
      g.commit("2026-08-03", BY_AGENT, "Ana");
      g.write({ "knowledge/moved/deploy.md": verified("v1", "2026-08-04") });
      g.commit("2026-08-04", "verify", "Ana");
      expect(await byline(g.root)).not.toHaveProperty("text_by_agent");
      // And moved back with other text, to where the list has what it was before.
      g.remove("knowledge/moved");
      g.write({ [DEPLOY]: verified("written there", "2026-08-04") });
      g.commit("2026-08-05", BY_AGENT, "Ana");
      g.write({ [DEPLOY]: verified("written there", "2026-08-06") });
      g.commit("2026-08-06", "verify", "Ana");
      expect(await byline(g.root)).not.toHaveProperty("text_by_agent");
    });

    it("says nothing where the list stops first, at a version its reader isn't shown", async () => {
      const g = kb();
      g.write({ [DEPLOY]: deploy("v2", { acl: "security" }) });
      g.commit("2026-08-01", "s", "Mallory");
      g.write({ [DEPLOY]: deploy("v2") });
      g.commit("2026-08-02", BY_AGENT, "Ana");
      g.write({ [DEPLOY]: verified("v2", "2026-08-03") });
      g.commit("2026-08-03", "verify", "Ana");
      for (const s of [reader(g.root), reader(g.root, SAM)]) expect(await byline(g.root, s)).not.toHaveProperty("text_by_agent");
    });

    it("says nothing of a text changed on disk since, and says it where only what's round it was", async () => {
      const g = kb();
      g.write({ [DEPLOY]: deploy("v2") });
      g.commit("2026-08-01", BY_AGENT, "Ana");
      g.write({ [DEPLOY]: verified("v2", "2026-08-02") });
      g.commit("2026-08-02", "verify", "Ana");
      g.write({ [DEPLOY]: verified("v2", "2026-08-03") });
      expect(await byline(g.root)).toMatchObject({ uncommitted: true, text_by_agent: "2026-08-01" });
      g.write({ [DEPLOY]: verified("by hand", "2026-08-03") });
      const b = await byline(g.root);
      expect(b).toMatchObject({ uncommitted: true });
      expect(b).not.toHaveProperty("text_by_agent");
    });

    it("asks git nothing more, or, where a merge brought the text, what it brought: four calls", async () => {
      const g = kb();
      const calls = async () => {
        const s = reader(g.root);
        const ran: string[] = [];
        (s as unknown as { git: GitRunner }).git = { ...GIT, run: (cwd, args, opts) => (ran.push(args[0]!), GIT.run(cwd, args, opts)) };
        return { b: await byline(g.root, s), ran };
      };
      g.write({ [DEPLOY]: deploy("v2") });
      g.commit("2026-08-01", BY_AGENT, "Ana");
      const { ran: before } = await calls();
      g.write({ [DEPLOY]: verified("v2", "2026-08-02") });
      g.commit("2026-08-02", "verify", "Ana");
      const verify = await calls();
      expect(verify.b).toMatchObject({ text_by_agent: "2026-08-01" });
      expect(verify.ran).toEqual(before);
      const merge = (branch: string, date: string) => g.git(["merge", "-q", "--no-ff", "-m", "Merge", branch], { GIT_AUTHOR_NAME: "Mel", GIT_COMMITTER_NAME: "Mel", GIT_AUTHOR_DATE: `${date}T12:00:00Z`, GIT_COMMITTER_DATE: `${date}T12:00:00Z` });
      for (const [branch, day, text, message] of [["edit", 3, verified("v3", "2026-08-02"), BY_AGENT], ["verify", 5, verified("v3", "2026-08-05"), "verify"]] as const) {
        g.git(["checkout", "-q", "-b", branch]);
        g.write({ [DEPLOY]: text });
        g.commit(`2026-08-0${day}`, message, "Ana");
        g.git(["checkout", "-q", "main"]);
        merge(branch, `2026-08-0${day + 1}`);
      }
      const merged = await calls();
      expect(merged.b).toMatchObject({ changed: { date: "2026-08-06" }, text_by_agent: "2026-08-04" });
      // The byline reads the newest merge as it did; the one that brought the text is read beside it.
      const reads = (ran: string[]) => ran.filter((c) => c === "log").length;
      expect(reads(merged.ran)).toBe(4); // the list, the branches' commits, the newest merge's, and the text's
      // And none where the newest, a merge too, altered the text.
      g.git(["checkout", "-q", "-b", "hand"]);
      g.write({ [DEPLOY]: verified("v4", "2026-08-05") });
      g.commit("2026-08-07", "by hand", "Ana");
      g.git(["checkout", "-q", "main"]);
      merge("hand", "2026-08-08");
      const last = await calls();
      expect(last.b).not.toHaveProperty("text_by_agent");
      expect(reads(last.ran)).toBe(3);
      expect(merged.ran.length - last.ran.length).toBe(4);
    });
  });

  it("on a team server, still names the person a commit was made for", async () => {
    const team = { serverLogin: "docsbot", isServer: (c) => isAccount(c, "docsbot", { name: null, email: null }) } as Partial<TeamWrites> as TeamWrites;
    const g = kb();
    g.write({ [DEPLOY]: deploy("v2") });
    g.commit("2026-08-01", `SUBJECT\n\nWhy.\n\n${YES}\nCo-authored-by: alice <1001+alice@users.noreply.github.com>`, "docsbot");
    const s = reader(g.root, SAM, team);
    expect(await said(g.root, s)).toEqual([true, true]);
    expect(await s.uiByline({ id: "deploy" })).toMatchObject({ changed: { by: ["@alice"], agent: true }, people: ["@alice", "Zed"] });
  });
});

/** An MCP client called `name` on a server over `service`, as `docsworth mcp` has it (`stdio`) or `serve` (`http`). */
async function connect(service: KnowledgeService, surface: "stdio" | "http", name: string) {
  const [c, s] = InMemoryTransport.createLinkedPair();
  await createMcpServer(service, { surface }).connect(s);
  const client = new Client({ name, version: "1" });
  await client.connect(c);
  cleanups.push(() => void client.close());
  return async (tool: string, args: Record<string, unknown>) => {
    const r = (await client.callTool({ name: tool, arguments: args })) as { isError?: boolean; structuredContent?: Record<string, any>; content: unknown };
    if (r.isError) throw new Error(JSON.stringify(r.content));
    return r.structuredContent!;
  };
}

function onGitHub(team?: Partial<TeamWrites>) {
  const acme = acmeOnGitHub();
  cleanups.push(acme.cleanup);
  writeFileSync(join(acme.root, "knowledge/runbooks/warm-cache.md"), page({ id: "rb-warm-cache", title: "Warm the cache", type: "runbook", owner_team: "platform", status: "draft" }));
  const gh = new FakeGitHub("acme/knowledge", "acme", { alice: { login: "alice", teams: ["platform", "devex", "payments"], push: true, id: 1001 } }, acme.root);
  const service = () => new KnowledgeService(acme.root, new IdentityProvider(loadConfig(acme.root), new GitHubClient("alice", { fetch: gh.fetch, sleep: async () => {} })), () => NOW, undefined, team as TeamWrites | undefined);
  /** The messages of the commits made while `run` ran. */
  const during = async (run: () => Promise<unknown>) => {
    const before = new Set(gh.commits.keys());
    await run();
    return [...gh.commits].filter(([sha]) => !before.has(sha)).map(([, c]) => c.message);
  };
  return { root: acme.root, gh, service, during };
}

const EDIT = { id: "rb-deploy-prod", edits: [{ old: "for at least 30 minutes", new: "for at least 45 minutes" }], reason: "Soak longer." };
const DRAFT = { type: "runbook", title: "Drain a node", owner_team: "platform", body: "# Drain a node\n\nSteps.\n", reason: "Asked for." };

describe("a write", () => {
  it.each([
    ["an agent's `docsworth mcp`, whatever it calls itself", "stdio", "docsworth-web", true, "Opened by Docsworth `propose_edit`. Written by an agent for @alice. Nothing merges"],
    ["the web app", "http", "docsworth-web", false, "Opened by Docsworth `propose_edit` from the web app, on behalf of @alice. Nothing merges"],
    ["the browser extension", "http", "docsworth-extension", false, "Opened by Docsworth `propose_edit` from the browser extension, on behalf of @alice. Nothing merges"],
    ["Claude Code over HTTP", "http", "claude-code", true, "Opened by Docsworth `propose_edit`. Written by an agent for @alice. Nothing merges"],
    ["Codex over HTTP", "http", "codex-mcp-client", true, "Opened by Docsworth `propose_edit`. Written by an agent for @alice. Nothing merges"],
    ["Cursor over HTTP", "http", "cursor-vscode", true, "Opened by Docsworth `propose_edit`. Written by an agent for @alice. Nothing merges"],
    ["a client over HTTP that isn't known", "http", "nightly-sync", false, "Opened by Docsworth `propose_edit` on behalf of @alice. Nothing merges"],
  ] as const)("through %s says so, or says nothing", async (_who, surface, name, agent, line) => {
    const f = onGitHub();
    const call = await connect(f.service(), surface, name);
    const messages = await f.during(() => call("propose_edit", EDIT));
    expect(messages).toHaveLength(1);
    expect(messages[0]!.endsWith(`\n\nSoak longer.${agent ? `\n\n${YES}` : ""}`)).toBe(true);
    expect(f.gh.pulls[0]!.body).toContain(`_${line} without owner review._`);
    expect(f.gh.pulls[0]!.body).not.toContain("Docsworth-Agent");
  });

  // Every tool that writes: what changes a page says who wrote it; a verification and a comment aren't a page's text.
  const CHANGES_A_PAGE = ["propose_edit", "draft_page", "ui_restore", "ui_move_folder"];
  const DOESNT = ["verify", "report_problem", "ui_comment", "ui_discard", "ui_followed"];

  it("is every tool that writes: one new to the registry is put on one of the two lists", () => {
    expect(TOOLS.filter((t) => t.write).map((t) => t.name).sort()).toEqual([...CHANGES_A_PAGE, ...DOESNT].sort());
  });

  it("says it in each commit that changes a page: an edit, a file added, a move, an update to a PR, a new page, one added to its PR, and a folder's move", async () => {
    const f = onGitHub();
    const call = await connect(f.service(), "http", "claude-code");
    const messages = await f.during(async () => {
      const { pr_number } = await call("propose_edit", { ...EDIT, attachments: [{ name: "soak.png", data: png().toString("base64") }], edits: [{ old: "for at least 30 minutes", new: "for at least 45 minutes ![soak](deploy-production.assets/soak.png)" }] });
      await call("propose_edit", { id: "rb-deploy-prod", append: "One more line.", reason: "r", pr_number });
      await call("propose_edit", { id: "rb-scale-cluster", move_to: "runbooks/scaling/scale-cluster.md", reason: "r" });
      const drafted = await call("draft_page", DRAFT);
      await call("draft_page", { ...DRAFT, title: "Drain a rack", pr_number: drafted.pr_number });
      const { seen } = await call("ui_move_folder", { from: "onboarding", to: "welcome" });
      expect(await call("ui_move_folder", { from: "onboarding", to: "welcome", reason: "r", seen })).toHaveProperty("pr_number");
    });
    expect(messages).toHaveLength(6);
    for (const m of messages) expect(m).toMatch(/[^\n]\n\nDocsworth-Agent: yes$/);
    expect(f.gh.pulls.map((p) => p.body.match(/_Opened by Docsworth[^@]*@alice/)?.[0])).toEqual([
      "_Opened by Docsworth `propose_edit`. Written by an agent for @alice",
      "_Opened by Docsworth `propose_edit`. Written by an agent for @alice",
      "_Opened by Docsworth `draft_page`. Written by an agent for @alice",
      "_Opened by Docsworth. Written by an agent for @alice",
    ]);
  });

  it("doesn't say it of a verify, a person's word, nor of a report of a problem", async () => {
    const f = onGitHub();
    const call = await connect(f.service(), "stdio", "claude-code");
    const messages = await f.during(async () => {
      for (const id of ["rb-warm-cache", "rb-scale-cluster"]) {
        await call("read", { id, include_stale: true });
        await call("verify", { id });
      }
      await call("report_problem", { id: "rb-deploy-prod", text: "Step 2 hung." });
    });
    expect(messages).toHaveLength(3);
    for (const m of messages) expect(m).not.toContain("Docsworth-Agent");
  });

  it("on a team server, says it in one block with the person's credit, which stays last", async () => {
    const f = onGitHub({ serverLogin: "docsbot", serverCanWrite: true, userId: 1001, record: () => {}, owns: () => true, forOf: () => "alice" });
    const messages = await f.during(async () => (await connect(f.service(), "http", "claude-code"))("propose_edit", EDIT));
    expect(messages).toEqual([`docs(rb-deploy-prod): proposed edit\n\nSoak longer.\n\n${YES}\nCo-authored-by: alice <1001+alice@users.noreply.github.com>`]);
  });

  it("in a folder with no repository, says it in that write's own snapshot: not in a hand's edit before it, nor in a person's after", async () => {
    const acme = copyAcme();
    cleanups.push(acme.cleanup);
    const who: Identity = { ...LOCAL_IDENTITY, login: "Luke", teams: new Set(["platform"]), canWrite: true };
    const service = () => new KnowledgeService(acme.root, fixedIdentity(who), () => NOW);
    const path = join(acme.root, "knowledge/runbooks/deploy-production.md");
    const [agent, tab] = [await connect(service(), "stdio", "claude-code"), await connect(service(), "http", "docsworth-web")];
    const byline = async () => (await tab("ui_byline", { id: "rb-deploy-prod" })).changed;
    await agent("propose_edit", { id: "rb-scale-cluster", append: "First.", reason: "r" });
    writeFileSync(path, `${readFileSync(path, "utf8")}\nBy hand.\n`);
    await agent("propose_edit", EDIT);
    expect(await byline()).toMatchObject({ by: ["Luke"], agent: true });
    await tab("propose_edit", { id: "rb-deploy-prod", append: "Mine.", reason: "r" });
    expect(await byline()).toEqual({ date: expect.any(String), by: ["Luke"] });
    const { commits } = await tab("ui_history", { id: "rb-deploy-prod" });
    expect(commits.map((c: { author: string; agent?: true }) => [c.author, c.agent])).toEqual([["Luke", undefined], ["Luke", true], ["edited outside Docsworth", undefined], ["edited outside Docsworth", undefined]]);
    // And it's all the store's messages hold.
    const messages = gitIn(acme.root)(["--git-dir", join(acme.root, ".knowledge/git"), "log", "--format=%B%x00", "refs/heads/main"]).split("\0").map((m) => m.trim());
    expect(new Set(messages.filter(Boolean))).toEqual(new Set(["snapshot", `snapshot\n\n${YES}`]));
  });
});
