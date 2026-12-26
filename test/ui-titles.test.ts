import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Identity } from "../src/core/acl.js";
import { type AuditEvent, AuditLog, type AuditSink } from "../src/core/audit-log.js";
import { loadConfig } from "../src/core/config.js";
import { GitHubClient } from "../src/core/github.js";
import { IdentityProvider, LOCAL_IDENTITY } from "../src/core/identity.js";
import { loadRepo } from "../src/core/repo.js";
import { startServer } from "../src/core/serve/server.js";
import { KnowledgeService, type ToolError } from "../src/core/service.js";
import { MAX_TITLE_IDS } from "../src/core/tool-registry.js";
import { FakeGitHub } from "./fake-github.js";
import { gitAt } from "./git-fixture.js";
import { acmeOnGitHub, copyAcme, fixedIdentity, NOW, page } from "./helpers.js";

// ui_titles: the titles of the pages a browser kept by id (recent, starred, watched), and every
// page's for the tree's filter. A hidden id and an unknown one are both absent, unsaid; the filter
// is ui_tree's, so a list the app draws by itself leaves the tab able to edit the page it's on.

const EDIT = { id: "rb-deploy-prod", edits: [{ old: "30 minutes", new: "45 minutes" }], reason: "r" };
const REFUSED = { code: "forbidden", message: expect.stringContaining("this session read pages restricted to @acme/security") };
const rejection = (p: Promise<unknown>) => p.then(() => undefined, (e: unknown) => e as ToolError);
const taintOf = (s: KnowledgeService) => [...(s as unknown as { tainted: Set<string> }).tainted].sort();

/** acme with a security page among the runbooks, and an internal page whose title links to a security page. */
const EXTRA: Record<string, string> = {
  "knowledge/runbooks/rotate-keys.md": page({ id: "rb-rotate-keys", title: "Rotate the signing keys", owner_team: "platform", acl: "security", last_verified: "2026-10-20" }),
  "knowledge/onboarding/titled.md": page({ id: "guide-titled", title: "Deploy ([key rotation](../security/rotate-db-credentials.md))", type: "guide", owner_team: "devex", last_verified: "2026-10-20" }),
};
const write = (root: string, files: Record<string, string>) => {
  for (const [p, text] of Object.entries(files)) writeFileSync(join(root, p), text);
};

let acme: ReturnType<typeof acmeOnGitHub>;
let gh: FakeGitHub;
const others: (() => void)[] = [];
beforeEach(() => {
  acme = acmeOnGitHub();
  write(acme.root, EXTRA);
  gh = new FakeGitHub("acme/knowledge", "acme", { sam: { login: "sam", teams: ["security"], push: true } }, acme.root);
});
afterEach(() => {
  acme.cleanup();
  for (const c of others.splice(0)) c();
  expect(gh.violations).toEqual([]);
});
const sam = () => new KnowledgeService(acme.root, new IdentityProvider(loadConfig(acme.root), new GitHubClient("sam", { fetch: gh.fetch })), () => NOW);
const local = (root = acme.root, who: Identity = LOCAL_IDENTITY) => new KnowledgeService(root, fixedIdentity(who), () => NOW);
const idsOf = (r: { pages: { id: string }[] }) => r.pages.map((p) => p.id).sort();

describe("ui_titles: the titles of kept ids", () => {
  it("gives each visible page's title and path, and nothing else of it", async () => {
    const r = await local().uiTitles({ ids: ["rb-rollback-deploy", "rb-deploy-prod"], with_acl: "internal" });
    expect(r.pages.sort((a, b) => a.id.localeCompare(b.id))).toEqual([
      { id: "rb-deploy-prod", title: "Deploy to production", path: "knowledge/runbooks/deploy-production.md" },
      { id: "rb-rollback-deploy", title: "Roll back a deploy", path: "knowledge/runbooks/rollback-deploy.md" },
    ]);
    expect(r.others).toBe(0);
  });

  it("answers for a hidden id exactly as for one that never was, filtered or not", async () => {
    const gone = copyAcme();
    others.push(gone.cleanup);
    write(gone.root, EXTRA);
    rmSync(join(gone.root, "knowledge/runbooks/rotate-keys.md"));
    for (const with_acl of [undefined, "internal", "security"]) {
      const ask = { ids: ["rb-rotate-keys", "never-was", "rb-deploy-prod"], ...(with_acl ? { with_acl } : {}) };
      const hidden = await local().uiTitles(ask);
      expect(idsOf(hidden)).toEqual(["rb-deploy-prod"]);
      expect(hidden.others).toBe(0);
      expect(JSON.stringify(hidden)).toBe(JSON.stringify(await local(gone.root).uiTitles(ask)));
    }
  });

  it("counts the visible pages the filter leaves out, and gives them unfiltered", async () => {
    const filtered = await sam().uiTitles({ ids: ["rb-rotate-keys", "guide-titled", "rb-deploy-prod"], with_acl: "internal" });
    expect(idsOf(filtered)).toEqual(["rb-deploy-prod"]);
    expect(filtered.others).toBe(2); // the team's page, and the internal one whose title names a team's
    const security = await sam().uiTitles({ ids: ["rb-rotate-keys", "guide-titled", "rb-deploy-prod"], with_acl: "security" });
    expect(idsOf(security)).toEqual(["guide-titled", "rb-deploy-prod", "rb-rotate-keys"]);
    const all = await sam().uiTitles({ ids: ["rb-rotate-keys", "rb-deploy-prod"] });
    expect(idsOf(all)).toEqual(["rb-deploy-prod", "rb-rotate-keys"]);
    expect(all.others).toBe(0);
  });

  it("filtered to internal, leaves the tab able to edit an internal page; unfiltered, it doesn't", async () => {
    const s = sam();
    await s.uiTitles({ ids: ["rb-rotate-keys", "guide-titled", "rb-deploy-prod"], with_acl: "internal" });
    expect(taintOf(s)).toEqual([]);
    expect((await s.proposeEdit(EDIT) as { pr_url: string }).pr_url).toMatch(/pull\/\d+$/);
    for (const id of ["rb-rotate-keys", "guide-titled"]) {
      const t = sam();
      await t.uiTitles({ ids: [id] });
      expect(taintOf(t), id).toEqual(["security"]);
      expect(await rejection(t.proposeEdit(EDIT)), id).toMatchObject(REFUSED);
    }
  });

  it("keeps the page being read whatever the filter, and refuses a hidden one as an unknown one", async () => {
    const r = await sam().uiTitles({ ids: ["guide-titled", "rb-rotate-keys"], with_acl: "internal", current: "guide-titled" });
    expect(idsOf(r)).toEqual(["guide-titled"]);
    expect(r.others).toBe(1);
    expect(await rejection(local().uiTitles({ with_acl: "internal", current: "pol-secrets" }))).toMatchObject({ code: "not_found", message: "no page with id `pol-secrets`" });
    expect(await rejection(local().uiTitles({ with_acl: "internal", current: "never-was" }))).toMatchObject({ code: "not_found", message: "no page with id `never-was`" });
  });
});

describe("ui_titles: every page, for the tree's filter", () => {
  it("lists exactly the visible pages, titles as the reader is shown them", async () => {
    const r = await local().uiTitles({ with_acl: "internal" });
    const visible = loadRepo(acme.root).pages.filter((p) => p.acl === "internal");
    expect(idsOf(r)).toEqual(visible.map((p) => p.id).sort());
    expect(r.pages.find((p) => p.id === "guide-titled")!.title).toBe("Deploy ([restricted page])");
    expect(r.others).toBe(0);
    expect(JSON.stringify(r)).not.toMatch(/rb-rotate-keys|pol-secrets|Rotate database credentials/);
  });

  it("leaves the tab able to edit, as the tree does, and counts what it left out", async () => {
    const s = sam();
    const r = await s.uiTitles({ with_acl: "internal" });
    expect(r.others).toBe(loadRepo(acme.root).pages.filter((p) => p.acl === "security").length + 1);
    expect(taintOf(s)).toEqual([]);
  });
});

describe("ui_titles: changes, for watched pages", () => {
  it("adds the date git last changed each page, and no such field unasked", async () => {
    const g = gitAt(acme.root);
    g.commit("2026-09-01");
    write(acme.root, { "knowledge/runbooks/rollback-deploy.md": `${readFileSync(join(acme.root, "knowledge/runbooks/rollback-deploy.md"), "utf8")}\nmore\n` });
    g.commit("2026-10-10");
    const r = await local().uiTitles({ ids: ["rb-rollback-deploy", "rb-deploy-prod"], changes: true });
    expect(Object.fromEntries(r.pages.map((p) => [p.id, p.changed]))).toEqual({ "rb-rollback-deploy": "2026-10-10", "rb-deploy-prod": "2026-09-01" });
    expect(Object.keys((await local().uiTitles({ ids: ["rb-rollback-deploy"] })).pages[0]!)).toEqual(["id", "title", "path"]);
  });

  it("gives ui_page's own version, in local mode with the page's attachments, so one that differs is a change", async () => {
    const folder = copyAcme(); // local mode, where an attachment changes the version too
    others.push(folder.cleanup);
    for (const s of [local(), local(folder.root)]) {
      const shown = (await s.uiPage({ id: "rb-rollback-deploy" })) as { version?: string };
      const [kept] = (await s.uiTitles({ ids: ["rb-rollback-deploy"], changes: true })).pages;
      expect(kept!.version).toMatch(/^[0-9a-f]{40}/);
      expect(kept!.version).toBe(shown.version);
    }
    const before = (await local(folder.root).uiTitles({ ids: ["rb-rollback-deploy"], changes: true })).pages[0]!.version;
    mkdirSync(join(folder.root, "knowledge/runbooks/rollback-deploy.assets"));
    writeFileSync(join(folder.root, "knowledge/runbooks/rollback-deploy.assets/flow.png"), "x");
    expect((await local(folder.root).uiTitles({ ids: ["rb-rollback-deploy"], changes: true })).pages[0]!.version).not.toBe(before);
  });
});

describe("ui_titles through the server", () => {
  it("is audited by how many ids were asked for and which came back; refuses too many; and answers to the list policy", async () => {
    const folder = copyAcme();
    others.push(folder.cleanup);
    const events: AuditEvent[] = [];
    const sink: AuditSink = { name: "memory", required: true, write: async (e) => void events.push(e) };
    const audit = new AuditLog([sink], { session: "s", server: { version: "test", repo: null, commit: null } }, () => NOW, () => {});
    const token = "t".repeat(43);
    const start = () => startServer({ root: folder.root, identity: fixedIdentity(LOCAL_IDENTITY), who: LOCAL_IDENTITY, audit, includeQueries: false, now: () => NOW, port: 0, token, extensions: new Set(), webRoot: null, log: () => {} });
    const connect = async (port: number) => {
      const c = new Client({ name: "docsworth-web", version: "0" });
      await c.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`), { requestInit: { headers: { authorization: `Bearer ${token}` } } }));
      return c;
    };
    const s = await start();
    try {
      const c = await connect(s.port);
      await c.callTool({ name: "ui_titles", arguments: { ids: ["rb-deploy-prod", "pol-secrets", "never-was"], with_acl: "internal", changes: true } });
      const event = events.find((e) => e.kind === "tool_call" && e.tool === "ui_titles")!;
      expect(event).toMatchObject({ outcome: "ok", args: { ids: 3, with_acl: "internal", changes: true }, returned: ["rb-deploy-prod"] });
      // Which hidden ids a browser kept isn't the log's to hold: only what was shown.
      expect(JSON.stringify(events)).not.toMatch(/pol-secrets|never-was/);
      const many = Array.from({ length: MAX_TITLE_IDS + 1 }, (_, i) => `p-${i}`);
      expect((await c.callTool({ name: "ui_titles", arguments: { ids: many } })).isError).toBe(true);
      expect((await c.callTool({ name: "ui_titles", arguments: { ids: many.slice(1) } })).isError).toBeFalsy();
      await c.close();
    } finally {
      await s.close();
    }
    const config = join(folder.root, ".knowledge/config.yaml");
    writeFileSync(config, `${readFileSync(config, "utf8")}policy:\n  tools:\n    list: { teams: [security] }\n`);
    expect(await rejection(local(folder.root).uiTitles({ ids: ["rb-deploy-prod"] }))).toMatchObject({ code: "forbidden", message: expect.stringContaining("ui_titles") });
  });
});
