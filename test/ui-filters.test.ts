import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { afterEach, describe, expect, it } from "vitest";
import { type Identity, redactLinks } from "../src/core/acl.js";
import { type AuditEvent, AuditLog, type AuditSink } from "../src/core/audit-log.js";
import { listedLabel } from "../src/core/filters.js";
import type { GitRunner } from "../src/core/git.js";
import { LOCAL_IDENTITY } from "../src/core/identity.js";
import { loadRepo } from "../src/core/repo.js";
import { startServer } from "../src/core/serve/server.js";
import { KnowledgeService, RepoLoader, type ToolError } from "../src/core/service.js";
import type { ChangedWithin } from "../src/core/tool-registry.js";
import { gitAt } from "./git-fixture.js";
import { rng } from "./acl-oracle.js";
import { fixedIdentity, INDEX, makeRepo, NOW, page } from "./helpers.js";

// Labels (`applies_to`), and the filters of the index (`ui_pages`) and people's search (`ui_search`):
// by label, folder and when a page last changed. `ui_filters` says what the app offers. A label or
// folder only a hidden page has is, in every answer, one that never was.

const SAM: Identity = { ...LOCAL_IDENTITY, teams: new Set(["security"]) };
const rejection = (p: Promise<unknown>) => p.then(() => undefined, (e: unknown) => e as ToolError);
const taintOf = (s: KnowledgeService) => [...(s as unknown as { tainted: Set<string> }).tainted].sort();
const service = (root: string, who: Identity = LOCAL_IDENTITY) => new KnowledgeService(root, fixedIdentity(who), () => NOW, new RepoLoader(root, { positions: true, now: () => NOW }));

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

const doc = (id: string, body: string, over: Parameters<typeof page>[0] = {}) => page({ id, title: id, ...over }, `# ${id}\n\n${body}\n`);
const VAULT = "knowledge/keys/vault/rotate.md";
/** Deploy notes in two folders, and a security page with a label and folders of its own. */
const FILES: Record<string, string> = {
  ...INDEX,
  "knowledge/runbooks/deploy.md": doc("deploy", "How to deploy the web tier.", { applies_to: ["service:web", "deploys", "service:web"] }),
  "knowledge/runbooks/db/restore.md": doc("restore", "Restore after a bad deploy.", { applies_to: ["service:db", "deploys"] }),
  "knowledge/guides/deploy-faq.md": doc("faq", "Questions about a deploy.", { applies_to: ["service:web"], type: "guide" }),
  [VAULT]: doc("rotate", "Rotate the deploy keys.", { acl: "security", owner_team: "security", applies_to: ["service:vault", "deploys"] }),
};
const OWNERS = "/knowledge/ @acme/platform\n/knowledge/keys/ @acme/security\n";
function repoOf(files: Record<string, string> = FILES) {
  const r = makeRepo(files, { codeowners: OWNERS });
  cleanups.push(r.cleanup);
  return r.root;
}
const idsOf = (r: { pages: { id: string }[] } | { results: { id: string }[] }) => ("pages" in r ? r.pages : r.results).map((p) => p.id).sort();

describe("ui_filters: what the filters offer", () => {
  it("gives the labels with how many pages carry each, once a page, and every folder a page is in or below", async () => {
    const r = await service(repoOf()).uiFilters();
    expect(r.labels).toEqual([
      { label: "deploys", pages: 2 },
      { label: "service:db", pages: 1 },
      { label: "service:web", pages: 2 },
    ]);
    expect(r.folders).toEqual(["guides", "runbooks", "runbooks/db"]);
  });

  it("answers a hidden page's label and folders exactly as if the page had never been, one named as a label too", async () => {
    // An internal page's label that is the hidden page's path: left out because of its shape, so
    // leaving it out says nothing of whether the page is there.
    const root = repoOf({ ...FILES, "knowledge/ops.md": doc("ops", "x", { applies_to: ["keys/vault/rotate.md", "ops"] }) });
    const [with_, all] = [await service(root).uiFilters(), await service(root).uiFilters({ all: true })];
    expect(with_.labels.map((l) => l.label)).toEqual(["deploys", "ops", "service:db", "service:web"]);
    expect(with_.others).toEqual({ labels: 0, folders: 0 });
    rmSync(join(root, VAULT));
    expect(await service(root).uiFilters()).toEqual(with_);
    expect(await service(root).uiFilters({ all: true })).toEqual(all);
  });

  it("reads internal pages alone unless asked, counting what that leaves out, so the tab can still edit", async () => {
    const s = service(repoOf(), SAM);
    const r = await s.uiFilters();
    expect(JSON.stringify(r)).not.toMatch(/vault|keys/);
    expect(r.labels.find((l) => l.label === "deploys")!.pages).toBe(2);
    expect(r.others).toEqual({ labels: 1, folders: 2 }); // service:vault; keys, keys/vault
    expect(taintOf(s)).toEqual([]);
    const all = await s.uiFilters({ all: true });
    expect(all.labels).toContainEqual({ label: "service:vault", pages: 1 });
    expect(all.labels).toContainEqual({ label: "deploys", pages: 3 });
    expect(all.folders).toEqual(["guides", "keys", "keys/vault", "runbooks", "runbooks/db"]);
    expect(all.others).toEqual({ labels: 0, folders: 0 });
    expect(taintOf(s)).toEqual(["security"]);
  });

  it("says why there are no change dates, and nothing where there are", async () => {
    const root = repoOf({ ...FILES, ".knowledge/config.yaml": "format: 1\nknowledge_root: knowledge\ngithub:\n  org: acme\n  repo: acme/knowledge\n" });
    expect((await service(root).uiFilters()).changed_why).toMatch(/isn't a git checkout/);
    gitAt(root).commit("2026-10-01");
    expect(await service(root).uiFilters()).not.toHaveProperty("changed_why");
  });
});

describe("listedLabel: a label that can stand apart from its page", () => {
  it("takes tags, and nothing shaped like a page's file, a link or a URL", () => {
    for (const tag of ["service:payments", "area/billing", "node.js", "C++", "on call", "@acme/web", "\u00e9quipe:paiements", "v1.2"]) expect(listedLabel(tag), tag).toBe(true);
    const shaped = ["keys/rotate.md", "rotate.MD", "rotate._md_", "[x](rotate)", "<rotate>", "rotate%2Emd", "rotate&#46;md", "keys\\rotate", "/keys/rotate", "docs.acme.com/keys", "https://docs.acme.com", "https://docs/keys/rotate", "x HTTP:localhost:3000/keys", "see //docs/keys", "0123456789abcdef0123456789abcdef", "01234567-89ab-cdef-0123-456789abcdef", "two\nlines", "", "x".repeat(101)];
    for (const l of shaped) expect(listedLabel(l), l).toBe(false);
  });

  it("offers none that redaction would change, on a plain repo and on docs sites, whose host may have no dot", () => {
    const pieces = ["service", ":", "payments", "keys", "/", "rotate", ".", "md", "vault", "_", "-", " ", "#", "@", "docs", "docs.acme.com", "www.", "github.com", "acme", "knowledge", "blob", "main", "https:", "~", "..", "m", "d", "rotate.md", "%2E", "&#46;", "(", ")", "[", "]", "<", ">", "`", "*", "\uff4d\uff44", "\uff44\uff4f\uff43\uff53", "\uff48ttps:"];
    // A URL put together, whole or not: its scheme, slashes, host, the site's path, and the hidden page's.
    const url = [["", "x ", " ", "see:"], ["https:", "http:", "HTTPS:", "https", ""], ["//", "/", "", "///", ": //"], ["docs", "localhost:3000", "wiki:8443", "docs.acme.com", "DOCS", "me@docs", "\uff44ocs"], ["/", "/docs/", "/docs//", ""], ["keys/vault/rotate", "keys/vault/rotate/", "keys/vault/rotate#top", "keys/vault", "KEYS/vault/rotate", "keys/vault/rotate x"]];
    const next = rng(20261223);
    const upTo = (n: number) => Math.floor(next() * n);
    const any = <T,>(xs: T[]) => xs[upTo(xs.length)]!;
    for (const site of ["", "https://docs.acme.com/docs/", "https://docs/docs/", "https://docs/", "http://localhost:3000/", "https://wiki:8443/docs/"]) {
      const root = repoOf({ ...FILES, ".knowledge/config.yaml": `format: 1\nknowledge_root: knowledge\ngithub:\n  org: acme\n${site && `site_url: ${site}\n`}` });
      const repo = loadRepo(root);
      const changed = (l: string) => redactLinks(l, "knowledge/runbooks/deploy.md", repo, LOCAL_IDENTITY) !== l;
      // The oracle sees one, by its file and by its URL on the site.
      expect(changed("../keys/vault/rotate.md")).toBe(true);
      if (site) expect(changed(`${site}keys/vault/rotate`), site).toBe(true);
      // A path with no extension is a tag's shape too, and redaction leaves it: it's text, not a link.
      const named = new Set(["keys/vault/rotate", "docs/keys/vault/rotate", "knowledge/keys/vault/rotate"].filter((l) => listedLabel(l) && changed(l)));
      let offered = 0;
      for (let i = 0; i < 1500; i++) {
        const label = i % 3 === 0 ? url.map(any).join("") : Array.from({ length: 1 + upTo(6) }, () => any(pieces)).join("");
        if (!listedLabel(label)) continue;
        offered++;
        if (changed(label)) named.add(label);
      }
      expect([...named], site).toEqual([]);
      expect(offered).toBeGreaterThan(200);
    }
  }, 120_000);
});

describe("by label and by folder", () => {
  it("lists and finds the pages that carry a label, exactly, and those in a folder or below it", async () => {
    const s = service(repoOf());
    expect(idsOf(await s.uiPages({ applies_to: "service:web" }))).toEqual(["deploy", "faq"]);
    expect(idsOf(await s.uiPages({ applies_to: "deploys", path: "runbooks/db" }))).toEqual(["restore"]);
    expect(idsOf(await s.uiPages({ applies_to: "service" }))).toEqual([]);
    expect(idsOf(await s.uiSearch({ query: "deploy " }))).toEqual(["deploy", "faq", "restore"]);
    expect(idsOf(await s.uiSearch({ query: "deploy ", applies_to: "service:web" }))).toEqual(["deploy", "faq"]);
    expect(idsOf(await s.uiSearch({ query: "deploy ", folder: "runbooks" }))).toEqual(["deploy", "restore"]);
    expect(idsOf(await s.uiSearch({ query: "deploy ", folder: "runbooks/db/" }))).toEqual(["restore"]);
    // A folder's name isn't the start of another's.
    expect(idsOf(await s.uiSearch({ query: "deploy ", folder: "run" }))).toEqual([]);
    expect((await rejection(s.uiSearch({ query: "deploy ", folder: "../src" })))!).toMatchObject({ code: "invalid", message: "path must stay inside the knowledge root" });
  });

  it("answers for a label or a folder only a hidden page has as for one that never was", async () => {
    const s = service(repoOf());
    expect(await s.uiPages({ applies_to: "service:vault" })).toEqual(await s.uiPages({ applies_to: "service:never" }));
    expect(await s.uiPages({ path: "keys" })).toEqual(await s.uiPages({ path: "never" }));
    for (const query of ["deploy ", "rotate ", "vault keys "]) {
      expect(await s.uiSearch({ query, applies_to: "service:vault" }), query).toEqual(await s.uiSearch({ query, applies_to: "service:never" }));
      expect(await s.uiSearch({ query, folder: "keys/vault" }), query).toEqual(await s.uiSearch({ query, folder: "never" }));
    }
    // To its own readers it's there.
    const sam = service(repoOf(), SAM);
    expect(idsOf(await sam.uiPages({ applies_to: "service:vault" }))).toEqual(["rotate"]);
    expect(idsOf(await sam.uiSearch({ query: "deploy ", folder: "keys" }))).toEqual(["rotate"]);
    expect(taintOf(sam)).toEqual(["security"]);
  });

  it("searches the filter's pages as if they were all there are: a typo none of them holds is forgiven", async () => {
    const s = service(repoOf({ ...FILES, "knowledge/guides/typo.md": doc("typo", "We deplay on Mondays.") }));
    expect(idsOf(await s.uiSearch({ query: "deplay " }))).toEqual(["typo"]);
    expect(idsOf(await s.uiSearch({ query: "deplay ", folder: "runbooks" }))).toEqual(["deploy", "restore"]);
  });
});

describe("changed_within", () => {
  /** NOW is 2026-11-02. Each page changed last on its own date; `late` was never committed. */
  function dated() {
    const root = repoOf({ ...INDEX, ".knowledge/config.yaml": "format: 1\nknowledge_root: knowledge\ngithub:\n  org: acme\n  repo: acme/knowledge\n" });
    const g = gitAt(root);
    const on = (date: string, id: string) => {
      g.write({ [`knowledge/${id}.md`]: doc(id, "A deploy note.") });
      g.commit(date);
    };
    for (const [date, id] of [["2025-11-01", "older"], ["2025-11-02", "year"], ["2026-08-02", "quarter"], ["2026-10-02", "month"], ["2026-10-25", "eight-days"], ["2026-10-26", "week"]] as const) on(date, id);
    g.write({ "knowledge/late.md": doc("late", "A deploy note.") });
    return root;
  }
  const WINDOWS: [ChangedWithin, string[]][] = [
    ["week", ["week"]],
    ["month", ["eight-days", "month", "week"]],
    ["quarter", ["eight-days", "month", "quarter", "week"]],
    ["year", ["eight-days", "month", "quarter", "week", "year"]],
  ];
  it("holds the pages git last changed since that day, that day included, and none it has no date for", async () => {
    const s = service(dated());
    for (const [window, ids] of WINDOWS) expect(idsOf(await s.uiSearch({ query: "deploy ", changed_within: window })), window).toEqual(ids);
    expect(idsOf(await s.uiSearch({ query: "deploy " }))).toEqual(["eight-days", "late", "month", "older", "quarter", "week", "year"]);
  });

  it("is refused, saying why, where git can't date the pages: never answered as if none had changed", async () => {
    const root = dated();
    // The oldest commit kept would date every page, as a shallow clone's does.
    writeFileSync(join(root, ".git/shallow"), readFileSync(join(root, ".git/refs/heads/main")));
    const s = service(root);
    const why = "this is a shallow clone, whose oldest commit would date every page it holds";
    expect(await rejection(s.uiSearch({ query: "deploy ", changed_within: "year" }))).toMatchObject({ code: "unavailable", message: `no change dates: ${why}` });
    expect(await s.uiFilters()).toMatchObject({ changed_why: why });
    expect(idsOf(await s.uiSearch({ query: "deploy " }))).toContain("older");
    expect(await rejection(s.uiSearch({ query: "deploy ", changed_within: "decade" as ChangedWithin }))).toMatchObject({ code: "invalid", message: "unknown changed_within `decade`" });
  });

  it("reads no history unless it's asked for", async () => {
    const s = service(dated());
    const read: string[] = [];
    const git = (s as unknown as { git: GitRunner }).git;
    (s as unknown as { git: GitRunner }).git = { ...git, run: (...a) => (read.push("run"), git.run(...a)), lines: (...a) => (read.push("lines"), git.lines(...a)) } as GitRunner;
    await s.uiSearch({ query: "deploy ", folder: ".", applies_to: "x" });
    expect(read).toEqual([]);
    await s.uiSearch({ query: "deploy ", changed_within: "week" });
    expect(read.length).toBeGreaterThan(0);
  });

  /** A git that waits at its first read until it's let go. */
  function pausing(s: KnowledgeService) {
    const git = (s as unknown as { git: GitRunner }).git;
    let open!: () => void;
    let started!: () => void;
    const gate = new Promise<void>((r) => (open = r));
    const at = new Promise<void>((r) => (started = r));
    (s as unknown as { git: GitRunner }).git = { ...git, run: async (...a) => (started(), await gate, git.run(...a)) } as GitRunner;
    return { at, open };
  }
  it.each([
    ["ui_search", (s: KnowledgeService) => s.uiSearch({ query: "deploy ", changed_within: "year" })],
    ["ui_filters", (s: KnowledgeService) => s.uiFilters()],
  ] as const)("%s answers from the pages, and under the policy, there are once git is read", async (_name, call) => {
    const root = dated();
    writeFileSync(join(root, "knowledge/week.md"), doc("week", "A deploy note.", { applies_to: ["only:week"] }));
    const s = service(root);
    const p = pausing(s);
    const pending = call(s);
    await p.at;
    writeFileSync(join(root, "knowledge/week.md"), doc("week", "A deploy note.", { applies_to: ["only:week"], acl: "security" }));
    s.invalidate();
    p.open();
    const answer = JSON.stringify(await pending);
    expect(answer).toContain(_name === "ui_search" ? '"id":"month"' : '"folders"');
    expect(answer).not.toContain("week");

    const refused = service(root);
    const q = pausing(refused);
    const second = rejection(call(refused));
    await q.at;
    const config = join(root, ".knowledge/config.yaml");
    writeFileSync(config, `${readFileSync(config, "utf8")}policy:\n  tools:\n    ${_name === "ui_search" ? "search" : "list"}: { teams: [] }\n`);
    refused.invalidate();
    q.open();
    expect(await second).toMatchObject({ code: "forbidden", message: expect.stringContaining(_name) });
  });
});

describe("through the server", () => {
  it("records a label and a folder only where the repo has one, never what was typed", async () => {
    const root = repoOf();
    const events: AuditEvent[] = [];
    const sink: AuditSink = { name: "memory", required: true, write: async (e) => void events.push(e) };
    const audit = new AuditLog([sink], { session: "s", server: { version: "test", repo: null, commit: null } }, () => NOW, () => {});
    const token = "t".repeat(43);
    const s = await startServer({ root, identity: fixedIdentity(LOCAL_IDENTITY), who: LOCAL_IDENTITY, audit, includeQueries: true, now: () => NOW, port: 0, token, extensions: new Set(), webRoot: null, log: () => {} });
    cleanups.push(() => s.close());
    const c = new Client({ name: "docsworth-web", version: "0" });
    await c.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${s.port}/mcp`), { requestInit: { headers: { authorization: `Bearer ${token}` } } }));
    cleanups.push(() => c.close());
    const argsOf = async (name: string, args: Record<string, unknown>) => {
      const before = events.length;
      const r = await c.callTool({ name, arguments: args });
      return { failed: Boolean(r.isError), args: events.slice(before).find((e) => e.kind === "tool_call")?.args };
    };
    expect(await argsOf("ui_search", { query: "deploy", applies_to: "service:web", folder: "runbooks/db", limit: 5 })).toEqual({ failed: false, args: { applies_to: "service:web", folder: "runbooks/db", limit: 5 } });
    expect(await argsOf("ui_search", { query: "deploy", applies_to: "pasted-secret", folder: "pasted/secret" })).toEqual({ failed: false, args: { applies_to: "<unknown>", folder: "<unknown>" } });
    expect(await argsOf("ui_search", { query: "deploy", folder: "pasted secret" })).toEqual({ failed: false, args: { folder: "<invalid>" } });
    expect(await argsOf("ui_pages", { applies_to: "pasted-secret" })).toEqual({ failed: false, args: { applies_to: "<unknown>" } });
    expect(await argsOf("ui_filters", { all: true })).toEqual({ failed: false, args: { all: true } });
    // The window is a closed set: another is refused before the tool runs.
    expect((await argsOf("ui_search", { query: "deploy", changed_within: "pasted secret" })).failed).toBe(true);
    expect(JSON.stringify(events)).not.toContain("pasted");
  });
});
