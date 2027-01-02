import { createHash } from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, describe, expect, it } from "vitest";
import { LOCAL_IDENTITY } from "../src/core/identity.js";
import { createMcpServer } from "../src/core/mcp/server.js";
import { INSTRUCTIONS, LOCAL_INSTRUCTIONS, LOCAL_WRITE_TOOLS } from "../src/core/mcp/text.js";
import { toolRefusal } from "../src/core/policy.js";
import { KnowledgeService } from "../src/core/service.js";
import { FIELD_CHECKS, TOOLS, toolSpec, WRITE_TOOLS } from "../src/core/tool-registry.js";
import { acmeOnGitHub, copyAcme, fixedIdentity, NOW } from "./helpers.js";

const cleanups: (() => void)[] = [];
afterEach(() => cleanups.splice(0).forEach((c) => c()));

describe("tool registry", () => {
  it("names exactly the tools a stdio server registers", async () => {
    const acme = copyAcme();
    cleanups.push(acme.cleanup);
    const service = new KnowledgeService(acme.root, fixedIdentity(LOCAL_IDENTITY), () => NOW);
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await createMcpServer(service).connect(serverSide);
    const client = new Client({ name: "registry-test", version: "0" });
    await client.connect(clientSide);
    cleanups.push(() => void client.close());
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual(TOOLS.filter((t) => t.surface === "all").map((t) => t.name).sort());
    // A tool that writes is annotated as one, and the other way round.
    for (const t of tools) expect(t.annotations?.readOnlyHint === true).toBe(!WRITE_TOOLS.has(t.name));
  });

  // R16: GitHub mode's words are byte for byte what they were before local mode had its own (pro's
  // bench reads INSTRUCTIONS through the host facade); local mode says where writes land. Changed since on purpose:
  // `propose_edit` and `verify` say a page's files, no longer files in other repositories.
  it("tells agents GitHub mode's text unchanged, and local mode's own", async () => {
    const listed = async (github: boolean) => {
      const acme = github ? acmeOnGitHub() : copyAcme();
      cleanups.push(acme.cleanup);
      const service = new KnowledgeService(acme.root, fixedIdentity(LOCAL_IDENTITY), () => NOW);
      cleanups.push(() => service.close());
      const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
      await createMcpServer(service).connect(serverSide);
      const client = new Client({ name: "text-test", version: "0" });
      await client.connect(clientSide);
      cleanups.push(() => void client.close());
      const { tools } = await client.listTools();
      const text = Object.fromEntries(tools.filter((t) => ["propose_edit", "draft_page", "verify"].includes(t.name)).map((t) => [t.name, { title: t.title, description: t.description }]));
      return { instructions: client.getInstructions() ?? "", text };
    };
    const sha = (s: string | undefined) => createHash("sha256").update(s ?? "").digest("hex");
    const github = await listed(true);
    expect(github.instructions).toBe(INSTRUCTIONS);
    expect(sha(github.instructions)).toBe("81cd8bb69b7aa9498cee14cf942bddf8dbccc651eda25e5c5744fcb31a353185");
    expect(Object.fromEntries(Object.entries(github.text).map(([k, v]) => [k, [sha(v.title), sha(v.description)]]))).toEqual({
      propose_edit: ["288e8d19f67c7f42ce2ae8b346f0d2f32153f9b281eef30e951189f5e012514f", "87e6429e76915a143c8dbc8b317375f38eafc033a442a75c2d48cf83b4066157"],
      draft_page: ["26b6c19befd087557b8a7e28f422122df6823fa444b47afab5b795f6dc942144", "2dfef4ddd86988c14ac61c4e76428805d85c6dc9e2f7b7f42f06c249ad85ccca"],
      verify: ["b652c017bd4b0a7beb8a2f7ef1d171afac058bf5ba698db2c3862d0aa3264976", "855023c930e13591a4a5767a2c0fb05b257c10a5d111bf945de63457e4396e64"],
    });
    const local = await listed(false);
    expect(local.instructions).toBe(LOCAL_INSTRUCTIONS);
    expect(local.instructions).toContain("`propose_edit` and `draft_page` change its files at once");
    expect(local.text).toEqual(Object.fromEntries(Object.entries(LOCAL_WRITE_TOOLS).map(([k, v]) => [k, { ...v }])));
    expect(local.text.propose_edit!.description).toContain("old\u2192new replacements");
    // `read` gives a pending page's verified copy: a body made from it would drop the change that waits.
    expect(local.text.propose_edit!.description).toMatch(/marked `pending`, `read` it with `include_stale` and write a `body` from its `draft_content`, never a whole `content`/);
    for (const t of Object.values(local.text)) expect(t.description).not.toMatch(/pull request against|opens a PR/);
  });

  // What an agent has to go on for an argument is its description. Both modes share these, so one that
  // speaks of a PR or the default branch says it's GitHub's: a folder has neither.
  it("describes every top-level argument it gives an agent, and names GitHub where one speaks of a PR", async () => {
    const acme = copyAcme();
    cleanups.push(acme.cleanup);
    const service = new KnowledgeService(acme.root, fixedIdentity(LOCAL_IDENTITY), () => NOW);
    cleanups.push(() => service.close());
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await createMcpServer(service).connect(serverSide);
    const client = new Client({ name: "arguments-test", version: "0" });
    await client.connect(clientSide);
    cleanups.push(() => void client.close());
    const { tools } = await client.listTools();
    const args = tools.flatMap((t) => Object.entries(t.inputSchema.properties ?? {}).map(([name, s]) => ({ arg: `${t.name}.${name}`, text: (s as { description?: string }).description ?? "" })));
    expect(args.map((a) => a.arg)).toEqual(expect.arrayContaining(["search.limit", "list.type", "propose_edit.move_to", "draft_page.reason"]));
    expect(args.filter((a) => !a.text).map((a) => a.arg)).toEqual([]);
    expect(args.filter((a) => /\bPRs?\b|pull request|default branch/.test(a.text) && !/GitHub/.test(a.text)).map((a) => a.arg)).toEqual([]);
  });

  it("has a shape check for every argument it lets the audit log record", () => {
    for (const t of TOOLS) for (const f of t.auditFields) expect(FIELD_CHECKS[f], `${t.name}.${f}`).toBeTypeOf("function");
  });

  it("checks the web app's view arguments before the audit log records them", () => {
    const ok = (f: string, v: unknown) => FIELD_CHECKS[f]!(v);
    expect([ok("around", "rb-deploy-prod"), ok("around", "Not An Id"), ok("around", 7)]).toEqual([true, false, false]);
    expect([ok("with_acl", "security"), ok("with_acl", "internal"), ok("with_acl", "../x"), ok("with_acl", true)]).toEqual([true, true, false, false]);
    expect([ok("all", true), ok("all", "yes"), ok("recent_all", false), ok("recent_all", 1)]).toEqual([true, false, true, false]);
    expect([ok("ids", ["rb-a", "rb-b"]), ok("ids", []), ok("ids", ["Not An Id"]), ok("ids", "rb-a"), ok("ids", Array(101).fill("rb-a"))]).toEqual([true, true, false, false, false]);
    expect([ok("changes", true), ok("changes", "true")]).toEqual([true, false]);
    expect([ok("supersedes", ["rb-a"]), ok("supersedes", ["Not An Id"]), ok("supersedes", "rb-a"), ok("supersedes", Array(21).fill("rb-a"))]).toEqual([true, false, false, false]);
    const file = { repo: "acme/infra", path: "docs/deploy.sh" };
    expect([ok("sources", [file]), ok("sources", []), ok("sources", [{ ...file, commit: "a".repeat(40) }]), ok("sources", [file, file]), ok("sources", file), ok("frontmatter", { sources: { add: [file] }, title: "T" }), ok("frontmatter", { supersedes: { add: ["rb-a"] } }), ok("frontmatter", { acl: "x" })]).toEqual([true, true, false, false, false, true, true, false]);
    expect([ok("drafts_all", true), ok("drafts_all", "true"), ok("long_all", true), ok("long_all", "true")]).toEqual([true, false, true, false]);
    expect([ok("commit", "a".repeat(40)), ok("commit", "b".repeat(64)), ok("commit", "a".repeat(41)), ok("commit", "A".repeat(40)), ok("commit", "abc1234")]).toEqual([true, true, false, false, false]);
    expect(["canonical", "draft", "deprecated", "overdue", "due_soon", "stale", 3].map((v) => ok("status", v))).toEqual([true, true, true, true, true, false, false]);
    expect(["title", "changed", "due", "owner", null].map((v) => ok("sort", v))).toEqual([true, true, true, false, false]);
  });

  it("records where a write landed: the PR it opened, or the file it changed in the folder (local mode)", () => {
    const returned = (name: string, sc: Record<string, unknown>) => toolSpec(name)!.returned(sc);
    const pr = { pr_url: "https://github.com/acme/knowledge/pull/1", pr_number: 1, branch: "docsworth/propose/x" };
    expect(returned("propose_edit", pr)).toEqual({ pr_url: pr.pr_url });
    const applied = { applied: true, id: "rb-x", path: "knowledge/runbooks/x.md", status: "draft", history: null };
    expect(returned("propose_edit", applied)).toEqual({ applied_path: "knowledge/runbooks/x.md" });
    expect(returned("verify", { ...applied, status: "canonical", last_verified: "2026-11-02" })).toEqual({ applied_path: "knowledge/runbooks/x.md" });
    expect(returned("draft_page", applied)).toEqual({ returned: ["rb-x"], applied_path: "knowledge/runbooks/x.md" });
    // An agent's verify in local mode asks its person: recorded as that, never as a verification.
    expect(returned("verify", { id: "rb-x", path: "knowledge/runbooks/x.md", verified: false, needs_person: true })).toEqual({ needs_person: true });
    // A path not said as applied is no write's.
    expect(returned("propose_edit", { path: "knowledge/runbooks/x.md" })).toEqual({});
  });

  it("tells an agent in local mode that its verify asks a person", () => {
    expect(LOCAL_INSTRUCTIONS).toContain("`verify` changes nothing here");
    expect(LOCAL_WRITE_TOOLS.verify.description).toMatch(/needs_person: true.*never run the command yourself/);
    // What it does without a person, who it refuses, and what to do where it has no link to give.
    expect(LOCAL_WRITE_TOOLS.verify.description).toMatch(/This tool writes nothing.*refused when the user isn't on the page's owning team.*for a deprecated page.*where there's none, `message` says how they can open it/);
    expect(INSTRUCTIONS).not.toContain("needs_person");
  });

  it("records the pages each view returned, and only those", () => {
    const returned = (name: string, sc: Record<string, unknown>) => toolSpec(name)!.returned(sc);
    expect(returned("ui_tree", { index: { id: "index" }, pages: [{ id: "a" }], dirs: ["runbooks"] })).toEqual({ returned: ["index", "a"] });
    expect(returned("ui_pages", { pages: [{ id: "a" }, { id: "b" }], teams: [{ team: "x" }] })).toEqual({ returned: ["a", "b"] });
    for (const name of ["ui_backlinks", "ui_links_out", "ui_related"]) expect(returned(name, { pages: [{ id: "a" }] })).toEqual({ returned: ["a"] });
    expect(returned("ui_titles", { pages: [{ id: "a" }], others: 2 })).toEqual({ returned: ["a"] });
    expect(returned("ui_folder", { index: { id: "i" }, pages: [{ id: "a" }], dirs: ["x"], others: 2 })).toEqual({ returned: ["i", "a"] });
    expect(returned("ui_tasks", { pages: [{ id: "a", tasks: [{ text: "t" }] }], others: 2, unread: 1 })).toEqual({ returned: ["a"] });
    // A page only its PR has is given no id, and so isn't recorded.
    expect(returned("ui_my_changes", { checked: true, changes: [{ number: 3, page: { id: "a", title: "A" } }, { number: 4, page: { title: "New" } }] })).toEqual({ returned: ["a"] });
    expect(returned("ui_my_changes", { checked: true, changes: [{ number: 3, page: { id: "a", title: "A" } }], reviews: { checked: true, changes: [{ number: 5, by: "sam", page: { id: "b", title: "B" } }, { number: 6, by: "sam", page: { title: "New" } }] } })).toEqual({ returned: ["a", "b"] });
    expect(returned("ui_my_changes", { checked: true, changes: [], reviews: { checked: false, why: "no" } })).toEqual({ returned: [] });
    expect(returned("ui_my_changes", { checked: true, folder: true, drafts: [{ id: "d" }] })).toEqual({ returned: ["d"] });
    expect(returned("ui_my_changes", { checked: false, why: "no" })).toEqual({ returned: [] });
    expect(returned("ui_overview", { due_soon: [{ id: "a" }], stale: [{ id: "b" }], recent: [{ id: "c" }], open_comments: [{ id: "d" }] })).toEqual({ returned: ["a", "b", "c", "d"] });
    for (const name of ["ui_history", "ui_byline", "ui_gone", "ui_since_verified", "ui_sources", "ui_source_change"]) expect(returned(name, { checked: true })).toEqual({});
    expect(returned("ui_filters", { labels: [{ label: "service:x", pages: 2 }], folders: ["runbooks"], others: { labels: 0, folders: 1 } })).toEqual({});
    // A change's sides name the pages their supersedes lists.
    expect(returned("ui_history", { before: { fields: { supersedes: ["a"] } }, after: { fields: { supersedes: ["a", "b"] } } })).toEqual({ returned: ["a", "b"] });
    expect(returned("ui_history", { version: { fields: { supersedes: ["a"] } } })).toEqual({ returned: ["a"] });
    expect(returned("ui_history", { before: { withheld: true }, after: { absent: true } })).toEqual({});
    for (const name of ["ui_folder", "ui_tasks", "ui_my_changes", "ui_tree", "ui_pages", "ui_filters", "ui_backlinks", "ui_related", "ui_titles", "ui_links_out", "ui_history", "ui_byline", "ui_gone", "ui_since_verified", "ui_sources", "ui_source_change"]) expect(toolSpec(name)).toMatchObject({ surface: "http", write: false });
    expect(toolSpec("ui_templates")).toMatchObject({ surface: "http", write: false, policy: "list", auditFields: [] });
    expect(toolSpec("ui_templates")!.returned({ templates: [{ links: { "knowledge/a.md": "a", "knowledge/b.md": "b" } }, { links: { "knowledge/a.md": "a" } }] })).toEqual({ returned: ["a", "b"] });
    // A copy's links: it's given a page's text, and returns no page.
    // What someone types as a link is no one's to read back: neither what's asked nor what's answered is recorded.
    expect(toolSpec("ui_link_check")).toMatchObject({ surface: "http", write: false, policy: "list", auditFields: ["with_acl"] });
    expect(toolSpec("ui_link_check")!.returned({ none: ["knowledge/a.md"], others: 1 })).toEqual({});
    expect(toolSpec("ui_dead_links")).toMatchObject({ surface: "http", write: false, policy: "read", auditFields: ["all", "limit"] });
    expect(toolSpec("ui_dead_links")!.returned({ pages: [{ id: "a", places: [{ text: "words" }] }] })).toEqual({ returned: ["a"] });
    expect(toolSpec("ui_copy_links")).toMatchObject({ surface: "http", write: false, policy: "draft_page", auditFields: ["path", "type"] });
    expect(toolSpec("ui_copy_links")!.returned({ body: "[x](./a.md)" })).toEqual({});
    // Discard: a person's write in local mode alone, answering to verify's policy, recorded where it landed.
    expect(toolSpec("ui_restore")).toMatchObject({ surface: "http", write: true, policy: "propose_edit", auditFields: ["id", "at"] });
    expect(toolSpec("ui_restore")!.returned({ pr_url: "https://github.com/a/b/pull/1", pr_number: 1 })).toMatchObject({ pr_url: "https://github.com/a/b/pull/1" });
    // A folder's move: propose_edit's; a preview returns the pages it names, a move where it landed.
    expect(toolSpec("ui_move_folder")).toMatchObject({ surface: "http", write: true, policy: "propose_edit", auditFields: ["from", "to", "all"], auditAs: { from: "folder" } });
    expect(toolSpec("ui_move_folder")!.returned({ preview: true, pages: [{ id: "a" }, { id: "b" }], linking: [{ id: "b" }, { id: "c" }] })).toEqual({ returned: ["a", "b", "c"] });
    expect(toolSpec("ui_move_folder")!.returned({ pr_url: "https://github.com/a/b/pull/1", pr_number: 1, moved: { pages: 2 } })).toMatchObject({ pr_url: "https://github.com/a/b/pull/1" });
    // Comments: read as the page is; written under a policy name of their own, recorded by id and commit.
    expect(toolSpec("ui_comments")).toMatchObject({ surface: "http", write: false, policy: "read", auditFields: ["id", "all"] });
    expect(toolSpec("ui_comments")!.returned({ links: { "knowledge/a.md": "a" }, threads: [{ text: "words" }] })).toEqual({ returned: ["a"] });
    // Which of them are for the caller: that they asked, and no page of it, which would say who was named.
    expect(toolSpec("ui_for_you")).toMatchObject({ surface: "http", write: false, policy: "read", auditFields: ["all"] });
    expect(toolSpec("ui_for_you")!.returned({ pages: [{ id: "a", items: [{ id: "b", by: "sam" }] }], others: ["c"] })).toEqual({});
    expect(toolSpec("report_problem")).toMatchObject({ surface: "all", write: true, policy: "comment", auditFields: ["id"] });
    expect(toolSpec("report_problem")!.returned({ id: "a", comment: "0123456789abcdef", commit: "a".repeat(40), message: "words" })).toEqual({ comment: "0123456789abcdef", comment_commit: "a".repeat(40) });
    expect(toolSpec("ui_comment")).toMatchObject({ surface: "http", write: true, policy: "comment", auditFields: ["id", "action", "comment", "reply_to"] });
    // Saying that it worked, and taking it back, are told apart.
    expect(toolSpec("ui_followed")).toMatchObject({ surface: "http", write: true, policy: "comment", auditFields: ["id", "undo"] });
    const [comment, commit] = ["0123456789abcdef", "a".repeat(40)];
    expect(toolSpec("ui_comment")!.returned({ id: "a", action: "add", comment, commit })).toEqual({ comment, comment_commit: commit });
    expect(toolSpec("ui_comment")!.returned({ comment, applied: true, path: ".knowledge/comments/a.json" })).toEqual({ comment, applied_path: ".knowledge/comments/a.json" });
    expect(toolSpec("ui_discard")).toMatchObject({ surface: "http", local: true, write: true, policy: "verify", auditFields: ["id"] });
    expect(toolSpec("ui_discard")!.returned({ applied: true, path: "knowledge/x.md" })).toEqual({ applied_path: "knowledge/x.md" });
    expect(TOOLS.filter((t) => t.local).map((t) => t.name)).toEqual(["ui_discard"]);
    // ui_page names the pages a waiting change's sides supersede, as a history's change does, once.
    const page = { id: "rb-x", links: { "knowledge/a.md": "a" }, verified: { change: { before: { fields: { supersedes: ["old", "a"] } }, after: { fields: { supersedes: ["old"] } } } } };
    expect(toolSpec("ui_page")!.returned(page)).toEqual({ returned: ["rb-x", "a", "old"] });
    expect(toolSpec("ui_page")!.returned({ id: "rb-x", links: { "knowledge/a.md": "a" } })).toEqual({ returned: ["rb-x", "a"] });
    // And those that replace it, which it names by title.
    expect(toolSpec("ui_page")!.returned({ ...page, replaced_by: { pages: [{ id: "a", title: "A" }, { id: "new", title: "New" }], others: 1 } })).toEqual({ returned: ["rb-x", "a", "new", "old"] });
    for (const n of ["ui_folder", "ui_tree", "ui_pages", "ui_filters", "ui_backlinks", "ui_related", "ui_titles"]) expect(toolSpec(n)!.policy).toBe("list");
    for (const n of ["ui_history", "ui_byline", "ui_links_out", "ui_gone", "ui_since_verified", "ui_sources", "ui_source_change"]) expect(toolSpec(n)!.policy).toBe("read");
    // Which of the page's sources, by its place: nothing of the file, or its repository, is recorded.
    expect(toolSpec("ui_source_change")!.auditFields).toEqual(["id", "source"]);
    expect(returned("ui_source_change", { repo: "acme/infra", path: "docs/a.md", before: "one", after: "two" })).toEqual({});
  });

  it("knows no tool by a name that only looks like an object property", () => {
    for (const name of ["constructor", "__proto__", "toString", "hasOwnProperty"]) expect(toolSpec(name)).toBeUndefined();
  });

  it("makes the policy refuse a name that is no tool, so an unregistered tool fails closed", () => {
    const policy = { tools: {}, writes: "enabled", require_human_approval: false, include_stale: "allowed", identity_cache_seconds: 300, github_unreachable: "refuse", guests: "none" } as const;
    expect(toolRefusal(policy, "acme", "search", LOCAL_IDENTITY)).toBeNull();
    expect(toolRefusal(policy, "acme", "ui_secret", LOCAL_IDENTITY)).toBe("no tool called `ui_secret`");
    expect(toolRefusal(policy, "acme", "__proto__", LOCAL_IDENTITY)).toBe("no tool called `__proto__`");
  });
});
