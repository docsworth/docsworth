import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { Identity } from "../src/core/acl.js";
import { AuditLog, type AuditEvent } from "../src/core/audit-log.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { LOCAL_IDENTITY } from "../src/core/identity.js";
import { auditTransport } from "../src/core/mcp/audit-transport.js";
import { createMcpServer } from "../src/core/mcp/server.js";
import { KnowledgeService } from "../src/core/service.js";
import { acmeWithIncidents, type Declared, INCIDENTS, taintOf } from "./collections-fixture.js";
import { gitAt } from "./git-fixture.js";
import { fixedIdentity, NOW, page } from "./helpers.js";

// What the web app is given of a collection: a page's fields and their inputs, the folder as a table or a board, a
// change to one in the page's history, and which collections a new page can be in.

const cleanups: (() => void)[] = [];
afterEach(() => cleanups.splice(0).forEach((c) => c()));
const DEVEX: Identity = { ...LOCAL_IDENTITY, login: "dana", teams: new Set(["devex"]), canWrite: true };
const SECURITY: Identity = { ...DEVEX, login: "sam", teams: new Set(["security"]) };
const SAM: Identity = { ...SECURITY, teams: new Set(["security", "devex"]) };
const incidents = (o?: Parameters<typeof acmeWithIncidents>[0]) => {
  const w = acmeWithIncidents(o);
  cleanups.push(w.cleanup);
  return w.root;
};
const service = (root: string, who: Identity = DEVEX) => {
  const s = new KnowledgeService(root, fixedIdentity(who), () => NOW);
  cleanups.push(() => s.close());
  return s;
};
type Shown = Awaited<ReturnType<KnowledgeService["uiFolder"]>> & { collection: object; view: { group: string | null; sort: object; where: object }; groups?: { option: string | null; total: number }[]; values?: Record<string, string[]>; typed?: string[] };
const folder = async (s: KnowledgeService, args: Parameters<KnowledgeService["uiFolder"]>[0]) => (await s.uiFolder(args)) as Shown;
const ids = (r: { pages: { id: string }[] }) => r.pages.map((p) => p.id);
const VAULT: Declared = { folder: "security", fields: { rotated: { type: "date" } } };

describe("ui_page", () => {
  it("gives the page's collection with its values, or with none, and which are redacted", async () => {
    const s = service(incidents({ files: { "knowledge/incidents/named.md": page({ id: "in-named", owner_team: "devex", fields: { cause: "See [it](../security/index.md)", severity: "sev1" } }) } }));
    expect(await s.uiPage({ id: "in-unsorted" })).toMatchObject({ collection: { folder: "incidents", fields: [{ name: "severity", type: "select", options: ["sev1", "sev2", "sev3"] }, { name: "started" }, {}, {}, {}, {}] } });
    const named = await s.uiPage({ id: "in-named" });
    expect(named).toMatchObject({ fields: { cause: "See [restricted page]", severity: "sev1" }, redacted_fields: ["cause"] });
    expect(named).not.toHaveProperty("invalid_fields");
    // One that doesn't fit too; made a line, it's no less all that's written.
    const bad = service(incidents({ files: { "knowledge/incidents/bad.md": page({ id: "in-bad", owner_team: "devex", fields: { severity: "See [it](../security/index.md)", cause: "Two\nlines" } }) } }));
    expect(await bad.uiPage({ id: "in-bad" })).toMatchObject({ fields: { severity: "See [restricted page]", cause: "Two lines" }, invalid_fields: ["severity", "cause"], redacted_fields: ["severity"] });
    for (const id of ["incidents", "rb-deploy-prod"]) for (const key of ["collection", "fields"]) expect(await s.uiPage({ id })).not.toHaveProperty(key);
  });

  it("notes the team that only a field of its verified copy names, with a change that waits", async () => {
    const root = incidents({ files: { "knowledge/incidents/named.md": page({ id: "in-named", owner_team: "devex", fields: { cause: "See [the quokka drill](../security/rotate-db-credentials.md)" } }) } });
    expect(await service(root, SAM).proposeEdit({ id: "in-named", reason: "why", frontmatter: { fields: { cause: "Cleared" } } })).toMatchObject({ applied: true, status: "draft" });
    const s = service(root, SAM);
    expect(await s.uiPage({ id: "in-named" })).toMatchObject({ fields: { cause: "Cleared" }, verified: { change: { before: { fields: { fields: { cause: expect.stringContaining("quokka") } } } } } });
    expect(taintOf(s)).toEqual(["security"]);
    // And its words are held as the page's own that others aren't shown.
    await expect(s.proposeEdit({ id: "in-named", reason: "why", append: "The quokka drill." })).rejects.toThrow(/words that `in-named` hides from them/);
  });
});

describe("ui_folder of a collection", () => {
  it("opens as its config says: a board in the options' order, an empty group counted, those that say nothing last", async () => {
    const r = await folder(service(incidents()), { path: "incidents" });
    expect(r).toMatchObject({ path: "incidents", index: { id: "incidents" }, collection: { folder: "incidents", sort: "-started", group: "severity" }, view: { group: "severity", sort: { by: "started", down: true }, where: {} }, total: 5, others: 0 });
    expect(r.groups).toEqual([{ option: "sev1", total: 2 }, { option: "sev2", total: 0 }, { option: "sev3", total: 1 }, { option: null, total: 2 }]);
    expect(ids(r)).toEqual(["in-queue-stuck", "in-db-failover", "in-slow-login", "in-odd", "in-unsorted"]);
    expect(r.pages[0]).toMatchObject({ title: "The payout queue stuck", owner_team: "devex", fields: { minutes: 95 } });
    expect(r.pages[3]).toMatchObject({ invalid_fields: ["severity", "started", "services", "minutes", "reviewed", "cause"] });
  });

  it("as a table, sorted and narrowed as asked, and what it can be narrowed by", async () => {
    const s = service(incidents());
    expect(ids(await folder(s, { path: "incidents", view: "view--table" }))).toEqual(["in-queue-stuck", "in-slow-login", "in-db-failover", "in-odd", "in-unsorted"]);
    expect(ids(await folder(s, { path: "incidents", view: "view--table--up-minutes" }))).toEqual(["in-db-failover", "in-slow-login", "in-queue-stuck", "in-odd", "in-unsorted"]);
    const r = await folder(s, { path: "incidents", view: "view--table--is-severity--sev1--is-reviewed--true", where: { services: "ledger", colour: "red" } });
    expect(r).toMatchObject({ pages: [{ id: "in-queue-stuck" }], total: 1, view: { group: null, where: { severity: "sev1", reviewed: "true", services: "ledger" } } });
    expect(r.values).toEqual({ started: ["2026-08-30", "2026-09-02", "2026-10-12"], services: ["ledger", "payments", "web"], minutes: ["7.5", "20", "95"], cause: ["A poison message"] });
    expect(ids(await folder(s, { path: "incidents", view: "view--table", limit: 2 }))).toHaveLength(2);
  });

  it("says which fields have more values than it offers, and takes one of those as it's typed", async () => {
    const day = (i: number) => new Date(Date.UTC(2026, 0, 1 + i)).toISOString().slice(0, 10);
    const long = `Ran out of ${"connections, ".repeat(9)}and stopped`;
    const root = incidents({ files: Object.fromEntries(Array.from({ length: 101 }, (_, i) => [`knowledge/incidents/day-${i}.md`, page({ id: `in-day-${i}`, owner_team: "devex", fields: { started: day(i), minutes: i % 3, ...(i === 7 ? { cause: long } : {}) } })])) });
    const s = service(root);
    const r = await folder(s, { path: "incidents", view: "view--table" });
    expect(r).toMatchObject({ typed: ["started", "cause"], values: { minutes: ["0", "1", "2", "7.5", "20", "95"], cause: ["A poison message"] } });
    expect(r.values).not.toHaveProperty("started");
    for (const [where, ...found] of [[{ started: day(50) }, "in-day-50"], [{ started: ` ${day(50)} ` }, "in-day-50"], [{ cause: long }, "in-day-7"], [{ minutes: "95.0" }, "in-queue-stuck"], [{ minutes: "many" }], [{ services: "ledger" }, "in-queue-stuck"]] as [Record<string, string>, ...string[]][])
      expect(ids(await folder(s, { path: "incidents", view: "view--table", where })), JSON.stringify(where)).toEqual(found);
    // A field with few is only offered; and what a team's pages say isn't told unasked.
    expect(await folder(service(incidents()), { path: "incidents" })).not.toHaveProperty("typed");
  });

  it("gives at most 50 cards of a group, and counts them all", async () => {
    const files = Object.fromEntries(Array.from({ length: 60 }, (_, i) => [`knowledge/incidents/2025/n-${i}.md`, page({ id: `n-${i}`, title: `N ${i}`, owner_team: "devex", fields: { severity: "sev2" } })]));
    const r = await folder(service(incidents({ files })), { path: "incidents", limit: 1000 });
    expect(r.groups![1]).toEqual({ option: "sev2", total: 60 });
    expect(r.pages.filter((p) => (p as { fields?: { severity?: string } }).fields?.severity === "sev2")).toHaveLength(50);
    expect(r.dirs).toEqual(["incidents/2025"]);
  });

  it("counts a team's pages apart until they're asked for, and then notes the team", async () => {
    const s = service(incidents(), SECURITY);
    const quiet = await folder(s, { path: "incidents" });
    expect([quiet.others, ids(quiet).includes("in-leaked-key"), quiet.groups![1]]).toEqual([1, false, { option: "sev2", total: 0 }]);
    // Whatever's asked: that one more is sev2 would be something of the team's page.
    for (const view of ["view--is-severity--sev2", "view--is-severity--sev1"]) expect((await folder(s, { path: "incidents", view })).others).toBe(1);
    expect(taintOf(s)).toEqual([]);
    const all = await folder(s, { path: "incidents", all: true, view: "view--table--is-severity--sev1" });
    expect([all.others, all.total]).toEqual([0, 2]);
    expect(taintOf(s)).toEqual(["security"]);
  });

  it("is a folder like any other where only a team's pages say it's a collection, until they're asked for", async () => {
    const files = { "knowledge/drills/a.md": page({ id: "dr-a", acl: "security", owner_team: "devex", fields: { rotated: "2026-10-01" } }) };
    const s = service(incidents({ files, collections: [{ ...VAULT, folder: "drills" }] }), SECURITY);
    const quiet = await s.uiFolder({ path: "drills" });
    expect(quiet).toEqual({ path: "drills", index: null, pages: [], total: 0, dirs: [], others: 1 });
    expect(taintOf(s)).toEqual([]);
    expect(await folder(s, { path: "drills", all: true })).toMatchObject({ collection: { folder: "drills" }, pages: [{ id: "dr-a", fields: { rotated: "2026-10-01" } }] });
    expect(taintOf(s)).toEqual(["security"]);
    // Opened on the team's own index, it adds nothing to that.
    expect(await folder(service(incidents({ collections: [VAULT] }), SECURITY), { path: "security" })).toHaveProperty("collection");
  });

  it("shows a collection inside another apart from it", async () => {
    const inner: Declared = { folder: "incidents/drills", fields: { passed: { type: "checkbox" } } };
    const files = { "knowledge/incidents/drills/a.md": page({ id: "dr-a", owner_team: "devex", fields: { passed: true, severity: "sev1" } }), "knowledge/incidents/drills/index.md": page({ id: "drills", owner_team: "devex" }) };
    const s = service(incidents({ files, collections: [INCIDENTS, inner] }));
    expect(ids(await folder(s, { path: "incidents" }))).not.toContain("dr-a");
    expect(await folder(s, { path: "incidents/drills" })).toMatchObject({ pages: [{ id: "dr-a", fields: { passed: true } }], view: { group: null, sort: { by: "title", down: false } } });
  });

  it("has a README.md beside the index.md it opens with as one more page, that says nothing", async () => {
    const s = service(incidents({ files: { "knowledge/incidents/README.md": page({ id: "in-readme", title: "Read me", owner_team: "devex", fields: { severity: "sev1" } }) } }));
    const r = await folder(s, { path: "incidents", view: "view--table" });
    expect(r.index).toMatchObject({ id: "incidents" });
    expect(r.pages.find((p) => p.id === "in-readme")).not.toHaveProperty("fields");
    expect(ids(await folder(s, { path: "incidents", view: "view--is-severity--sev1" }))).not.toContain("in-readme");
    expect(await s.uiPage({ id: "in-readme" })).not.toHaveProperty("collection");
  });

  it("is a plain list of pages, with no value, for someone the policy lets list and not read", async () => {
    const root = incidents();
    const config = join(root, ".knowledge/config.yaml");
    writeFileSync(config, `${readFileSync(config, "utf8").trimEnd()}\npolicy:\n  tools:\n    read: { teams: [platform] }\n`);
    const r = await service(root).uiFolder({ path: "incidents" });
    expect(r).not.toHaveProperty("collection");
    expect(JSON.stringify(r)).not.toMatch(/sev1|poison/);
  });
});

describe("a page's history", () => {
  it("shows a field that a change set, as the reader may see it, and notes the team it names", async () => {
    const root = incidents();
    const g = gitAt(root);
    g.commit("2026-10-01");
    const path = "knowledge/incidents/slow-login.md";
    g.write({ [path]: readFileSync(join(root, path), "utf8").replace("severity: sev3", "severity: sev2\n  cause: See [it](../security/index.md)") });
    const commit = g.commit("2026-10-02");
    const s = service(root);
    const change = (await s.uiHistory({ id: "in-slow-login", commit })) as unknown as { before: { fields: object }; after: { fields: object } };
    expect([change.before.fields, change.after.fields]).toMatchObject([{ fields: { severity: "sev3" } }, { fields: { severity: "sev2", cause: "See [restricted page]" } }]);
    const sam = service(root, SECURITY);
    await sam.uiHistory({ id: "in-slow-login", commit });
    expect(taintOf(sam)).toEqual(["security"]);
  });
});

describe("ui_capabilities", () => {
  it("gives the collections a new page can be in: a team's own only for a page for it, which notes the team", async () => {
    const root = incidents({ collections: [INCIDENTS, VAULT] });
    const s = service(root, SECURITY);
    const folders = (r: object) => (r as { collections?: { folder: string }[] }).collections?.map((c) => c.folder);
    expect(folders(await s.uiCapabilities())).toEqual(["incidents"]);
    expect(taintOf(s)).toEqual([]);
    expect(folders(await s.uiCapabilities({ with_acl: "internal" }))).toEqual(["incidents"]);
    expect(folders(await s.uiCapabilities({ with_acl: "payments" }))).toEqual(["incidents"]);
    expect(taintOf(s)).toEqual([]);
    expect(folders(await s.uiCapabilities({ with_acl: "security" }))).toEqual(["incidents", "security"]);
    expect(taintOf(s)).toEqual(["security"]);
    // A page for everyone says that a folder's there, whatever team's page its title names: the title isn't given.
    const drills = { "knowledge/drills/a.md": page({ id: "dr-a", owner_team: "devex", title: "After [the keys](../security/rotate-db-credentials.md)" }) };
    const sam = service(incidents({ files: drills, collections: [{ ...VAULT, folder: "drills" }] }), SECURITY);
    expect(folders(await sam.uiCapabilities())).toEqual(["drills"]);
    expect(taintOf(sam)).toEqual([]);
    // Whose own it can be asked about: a team they're on, whether or not it owns a page. `teams` are those that own some.
    expect(await service(root, { ...DEVEX, teams: new Set(["quiet", "devex"]) }).uiCapabilities()).toMatchObject({ on_teams: ["devex", "quiet"], teams: expect.not.arrayContaining(["quiet"]) });
    // To someone not on it, its own is as one that isn't there.
    expect(await service(root).uiCapabilities({ with_acl: "security" })).toEqual(await service(root).uiCapabilities());
    expect(await service(incidents({ collections: [] })).uiCapabilities()).not.toHaveProperty("collections");
  });
});

describe("the audit log", () => {
  it("has the names of the fields asked by, those the config declares, and never a value", async () => {
    const s = service(incidents());
    const events: AuditEvent[] = [];
    const audit = new AuditLog([{ name: "kept", required: false, write: async (e: AuditEvent) => void events.push(e) }], { session: "s", server: { version: "0", repo: null, commit: null } }, () => NOW, () => {});
    const [c, sv] = InMemoryTransport.createLinkedPair();
    await createMcpServer(s, { surface: "http" }).connect(auditTransport(sv, audit, async () => DEVEX, { includeQueries: true, log: () => {}, known: () => s.knownValues() }));
    const client = new Client({ name: "t", version: "0" });
    await client.connect(c);
    cleanups.push(() => void client.close());
    await client.callTool({ name: "list", arguments: { fields: { severity: "sev1", "ghp_secret": "hunter2" } } });
    await client.callTool({ name: "ui_folder", arguments: { path: "incidents", view: "view--table", where: { cause: "hunter2" } } });
    await client.callTool({ name: "draft_page", arguments: { type: "guide", title: "T", owner_team: "devex", dir: "incidents", body: "B", reason: "r", fields: { cause: "hunter2" } } });
    await audit.flush();
    const args = events.filter((e) => e.args).map((e) => [e.tool, e.args]);
    expect(args).toContainEqual(["list", { fields: "<unknown>,severity" }]);
    expect(args).toContainEqual(["draft_page", expect.objectContaining({ fields: "cause" })]);
    expect(JSON.stringify(events)).not.toMatch(/hunter2|ghp_secret|view--/);
  });
});
