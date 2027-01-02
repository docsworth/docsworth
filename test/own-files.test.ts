import { renameSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadConfig } from "../src/core/config.js";
import { splitFrontmatter } from "../src/core/frontmatter.js";
import { IdentityProvider } from "../src/core/identity.js";
import { lintRepo } from "../src/core/lint.js";
import { loadRepo } from "../src/core/repo.js";
import { createMcpServer } from "../src/core/mcp/server.js";
import { KnowledgeService, resetSourceCaches } from "../src/core/service.js";
import { outsidePages } from "../src/core/source-rules.js";
import { NOT_NAMED } from "../src/core/writes.js";
import { FAKE_REPO_ID } from "./fake-github.js";
import { FakeSourceRepos } from "./fake-source-repos.js";
import { copyAcme, makeRepo, NOW, overHttp, page } from "./helpers.js";
import { writePathFixture } from "./write-path-fixture.js";

// A page that names a file beside the pages, in its own repository: a runbook, and the script next to
// it. Never one among the pages, which have readers of their own (docs/format-spec.md, "Sources").

const AMONG = "in the knowledge repository's pages folder, or in its .knowledge: a page can name only that repository's other files";
const C1 = "a".repeat(40);

describe("outsidePages: the rule", () => {
  it.each([
    ["scripts/deploy.sh", ["knowledge"], true],
    ["knowledge.sh", ["knowledge"], true],
    ["ops/knowledge/a.sh", ["knowledge"], true],
    ["knowledge/a.md", ["knowledge"], false],
    ["Knowledge/A.md", ["knowledge"], false],
    ["knowledge/a.md", ["KNOWLEDGE"], false],
    ["knowledge", ["knowledge"], false],
    ["docs/kb/a.md", ["docs/kb"], false],
    ["docs/ci.yml", ["docs/kb"], true],
    ["docs/kb/a.md", ["./docs//kb/"], false],
    ["caf\u00e9/a.md", ["cafe\u0301"], false],
    ["wiki/a.md", ["knowledge", "wiki"], false],
    [".knowledge/config.yaml", ["knowledge"], false],
    [".Knowledge/verified/a.md", ["docs"], false],
    // A folder that holds them, and one beside them.
    ["docs", ["docs/kb"], false],
    ["Docs", ["docs/kb"], false],
    ["docs", ["docs-site/kb"], true],
    ["services/shop", ["knowledge", "services/shop/wiki"], false],
    ["services/shop", ["knowledge", "services/pay/wiki"], true],
    ["scripts/deploy.sh", ["."], false],
    ["scripts/deploy.sh", [""], false],
  ])("%s, with the pages in %j: %s", (path, folders, may) => {
    expect(outsidePages(path, folders)).toBe(may);
  });
});

describe("a page as it's loaded", () => {
  const config = (more = "") => `format: 1\nknowledge_root: knowledge\n${more}github:\n  org: acme\n  repo: acme/knowledge\n`;
  const load = (paths: string[], more?: string) => {
    const repo = makeRepo({ "knowledge/a.md": page({ sources: paths.map((path) => ({ repo: "Acme/Knowledge", path, commit: C1 })) }) }, { config: config(more) });
    try {
      const { sources, sourcesProblem } = repo.byId.get("a-page")!;
      return { paths: sources!.map((s) => s.path), problem: sourcesProblem, lint: lintRepo(repo, NOW).diagnostics.filter((d) => d.rule === "sources").map((d) => d.message) };
    } finally {
      repo.cleanup();
    }
  };
  it("keeps a file beside the pages, and refuses one among them, a mirrored wiki's or Docsworth's own without its path", () => {
    expect(load(["scripts/deploy.sh", "Makefile"])).toEqual({ paths: ["scripts/deploy.sh", "Makefile"], problem: undefined, lint: [] });
    for (const path of ["knowledge/secret.md", "KNOWLEDGE/secret.md", ".knowledge/secret.md", "wiki/secret.md"]) {
      const r = load(["scripts/deploy.sh", path], "mirror:\n  out_dir: wiki\n");
      expect(r, path).toEqual({ paths: [], problem: `\`sources[1]\` is ${AMONG}`, lint: [`\`sources[1]\` is ${AMONG}`] });
    }
  });

  it("refuses one of the pages by where they are in git, where the pages' folder is a link", () => {
    const repo = makeRepo({ "knowledge/a.md": page({ sources: [{ repo: "acme/knowledge", path: "handbook/secret.md", commit: C1 }] }) }, { config: config() });
    try {
      expect(repo.byId.get("a-page")!.sources).toHaveLength(1);
      renameSync(join(repo.root, "knowledge"), join(repo.root, "handbook"));
      symlinkSync("handbook", join(repo.root, "knowledge"));
      expect(loadRepo(repo.root).byId.get("a-page")).toMatchObject({ sources: [], sourcesProblem: `\`sources[0]\` is ${AMONG}` });
    } finally {
      repo.cleanup();
    }
  });
});

const DEPLOY = "knowledge/runbooks/deploy-production.md"; // verified 2026-10-15
const SECRET = "knowledge/security/secret-plan.md"; // the security team's
const SCRIPT = "scripts/deploy.sh";
const OWN = { repo: "acme/knowledge", path: SCRIPT };

describe("on GitHub", () => {
  let t: ReturnType<typeof writePathFixture>;
  const cleanups: (() => void)[] = [];
  /** `path` pushed to main and the checkout at `at`, and the commit that did. */
  const push = (path: string, content: string, at: string) => {
    t.gh.now = at;
    t.both(path, content);
    return t.gh.head("main");
  };
  beforeEach(() => {
    vi.useFakeTimers({ now: NOW, toFake: ["Date"] }); // GitHub's record of a branch goes back a year from the real day
    t = writePathFixture({ [SECRET]: page({ id: "rb-secret-plan", title: "Secret plan", owner_team: "security", acl: "security" }, "# Secret plan\n\nZanzibar.\n") });
    cleanups.push(t.cleanup);
  });
  afterEach(() => {
    expect(t.gh.violations).toEqual([]);
    cleanups.splice(0).forEach((f) => f());
    resetSourceCaches();
    vi.useRealTimers();
  });

  type Answer = { data: Record<string, any>; error?: undefined } | { data?: undefined; error: { code: string; message: string } };
  async function agent(service: KnowledgeService) {
    const [a, b] = InMemoryTransport.createLinkedPair();
    await createMcpServer(service).connect(b);
    const client = new Client({ name: "own-files", version: "0" });
    await client.connect(a);
    cleanups.push(() => (void client.close(), service.close()));
    return async (name: string, args: Record<string, unknown>): Promise<Answer> => {
      const r = (await client.callTool({ name, arguments: args })) as { isError?: boolean; structuredContent?: any; content: { text: string }[] };
      return r.isError ? { error: r.structuredContent?.error ?? { code: "?", message: r.content[0]!.text } } : { data: r.structuredContent };
    };
  }
  const as = (login: string) => (resetSourceCaches(), agent(t.service(login)));
  const web = (login: string) => (resetSourceCaches(), overHttp(t.service(login)));
  /** The deploy runbook names `sources`, on main and in the checkout. */
  const names = (sources: { repo: string; path: string; commit: string }[], more = "") =>
    t.both(DEPLOY, t.gh.file(DEPLOY)!.replace("review_every:", `sources:\n${sources.map((s) => `  - repo: ${s.repo}\n    path: ${s.path}\n    commit: ${s.commit}\n`).join("")}${more}review_every:`));
  const name = (add: unknown[]) => ({ id: "rb-deploy-prod", frontmatter: { sources: { add } }, reason: "It describes the script." });

  it("a page and its script, from naming it to quiet again: named by its path alone, changed, told, verified", async () => {
    const then = push(SCRIPT, "blue\n", "2026-10-01T10:00:00Z");
    const now = push(SCRIPT, "green\n", "2026-10-20T10:00:00Z");
    const { data } = await (await as("alice"))("propose_edit", name([{ path: SCRIPT }]));
    // As it stood on the page's verified day, and with its repository written in the page.
    expect(data!.sources.named).toEqual([{ ...OWN, commit: then, changed_since: `https://github.com/acme/knowledge/compare/${then}..${now}` }]);
    const text = t.gh.file(DEPLOY, t.gh.pulls.at(-1)!.head)!;
    expect(splitFrontmatter(text).data!.sources).toEqual([{ ...OWN, commit: then }]);

    t.both(DEPLOY, text);
    const ask = await as("alice");
    const told = await ask("read", { id: "rb-deploy-prod" });
    expect(told.data).toMatchObject({ citable: true, source_changed: true, changed_sources: [{ ...OWN, commit: then, change: "modified" }] });
    expect(told.data).not.toHaveProperty("source_unchecked");
    const head = t.gh.head("main");
    expect((await ask("verify", { id: "rb-deploy-prod" })).data).toMatchObject({ sources: { repinned: [{ ...OWN, from: then, to: head, change: { state: "changed" } }], left: [] } });
    const after = await ask("read", { id: "rb-deploy-prod" });
    expect(after.data).not.toHaveProperty("source_changed");
    expect(after.data).not.toHaveProperty("source_unchecked");
  });

  it("in a new page, by its path alone; and the same file with and without its repository is one file", async () => {
    const head = push(SCRIPT, "blue\n", "2026-10-01T10:00:00Z");
    const ask = await as("alice");
    const draft = (sources: unknown) => ask("draft_page", { type: "runbook", title: "Roll back by hand", owner_team: "platform", body: "Run it.\n", reason: "r", sources });
    expect(await draft([{ path: SCRIPT }])).toMatchObject({ data: { sources: { named: [{ ...OWN, commit: head }] } } });
    expect((await draft([{ path: SCRIPT }, { ...OWN, repo: "ACME/knowledge" }])).error).toEqual({ code: "invalid", message: "`sources[1]` names the same file as `sources[0]`" });
  });

  it("refuses one of the pages, by this repository's name or an old one, in any case, before GitHub is asked for it", async () => {
    const fake = new FakeSourceRepos();
    fake.add("acme/wiki", { id: FAKE_REPO_ID }); // this repository's old name
    fake.commit("acme/wiki", { [SECRET]: "s", [SCRIPT]: "blue" });
    t.gh.sources = fake;
    const ask = await as("alice");
    const before = t.gh.requests.length;
    for (const file of [{ path: SECRET }, { path: SECRET.toUpperCase() }, { path: ".knowledge/config.yaml" }, { repo: "acme/wiki", path: SECRET }]) {
      const said = `can't name \`${file.path}\` in \`${file.repo ?? "acme/knowledge"}\` (it's ${AMONG})`;
      expect((await ask("propose_edit", name([file]))).error, file.path).toEqual({ code: "invalid", message: said });
    }
    expect(t.gh.requests.slice(before).filter((r) => r.path.includes("/git/trees/"))).toEqual([]);
    expect(fake.requests.filter((r) => r.includes("/git/"))).toEqual([]);
    expect((await ask("propose_edit", name([{ repo: "acme/wiki", path: SCRIPT }]))).data!.sources.named).toMatchObject([{ repo: "acme/wiki", path: SCRIPT }]);
  });

  it("goes by the config on GitHub too, where the pages have moved since this checkout", async () => {
    const pin = push("handbook/plan.md", "one\n", "2026-10-01T10:00:00Z");
    names([{ repo: "acme/knowledge", path: "handbook/plan.md", commit: pin }]);
    push("handbook/plan.md", "two\n", "2026-10-20T10:00:00Z");
    expect((await web("alice").uiSources({ id: "rb-deploy-prod" })).sources).toMatchObject([{ path: "handbook/plan.md", state: "changed" }]);
    const config = t.gh.file(".knowledge/config.yaml")!;
    t.gh.push("main", ".knowledge/config.yaml", config.replace(/^knowledge_root:.*$/m, "knowledge_root: handbook"));
    expect((await web("alice").uiSources({ id: "rb-deploy-prod" })).sources).toEqual([{ state: "unchecked", reason: `it's ${AMONG}` }]);
    expect((await (await as("alice"))("propose_edit", name([{ path: "handbook/other.md" }]))).error).toEqual({ code: "invalid", message: `can't name \`handbook/other.md\` in \`acme/knowledge\` (it's ${AMONG})` });
    // One that can't be read says where nothing is, so nothing is named.
    for (const unreadable of ["format: [", `${config}# ${"x".repeat(300 * 1024)}\n`]) {
      t.gh.push("main", ".knowledge/config.yaml", unreadable);
      const why = "the knowledge repository's config on GitHub couldn't be read, so where its pages are isn't known";
      expect((await web("alice").uiSources({ id: "rb-deploy-prod" })).sources).toEqual([{ state: "unchecked", reason: why }]);
      // Verify says the same, not that the repository couldn't be confirmed: the config is what needs mending.
      const ask = await as("alice");
      await ask("read", { id: "rb-deploy-prod" });
      expect(await ask("verify", { id: "rb-deploy-prod" })).toMatchObject({ data: { sources: { repinned: [], left: [{ reason: why }] } } });
    }
  });

  it("knows the pages where their folder is a symbolic link on GitHub, now or at the commit named; and of one it can't follow, names nothing", async () => {
    const config = t.gh.file(".knowledge/config.yaml")!;
    const rooted = (root: string) => t.gh.push("main", ".knowledge/config.yaml", config.replace(/^knowledge_root:.*$/m, `knowledge_root: ${root}`));
    rooted("docs/kb");
    t.gh.push("main", "docs", "handbook", "120000");
    const pin = push("handbook/kb/plan.md", "Zanzibar\n", "2026-10-01T10:00:00Z");
    names([{ repo: "acme/knowledge", path: "handbook/kb/plan.md", commit: pin }]);
    push("handbook/kb/plan.md", "moved\n", "2026-10-20T10:00:00Z");
    expect((await web("alice").uiSources({ id: "rb-deploy-prod" })).sources).toEqual([{ state: "unchecked", reason: `it's ${AMONG}` }]);
    // The pages have moved since: what it said as one of them is still not shown.
    t.gh.push("main", ".knowledge/config.yaml", config);
    const then = await web("alice").uiSourceChange({ id: "rb-deploy-prod", source: 0 });
    expect(then).toMatchObject({ state: "changed", why: "it was among the knowledge repository's pages at the commit this page names" });
    expect(JSON.stringify(then)).not.toContain("Zanzibar");
    // Up and over is followed, from where the link is: the folders above it are none.
    t.gh.push("main", "docs", null);
    t.gh.push("main", "a/docs", "../handbook", "120000");
    rooted("a/docs/kb");
    expect((await web("alice").uiSources({ id: "rb-deploy-prod" })).sources).toEqual([{ state: "unchecked", reason: `it's ${AMONG}` }]);
    // One that leads out of the repository, round in a ring, or up from a name that may be a link itself: where the pages are can't be told.
    for (const to of ["../elsewhere", "docs", "/srv/docs", "alias/../handbook"]) {
      t.gh.push("main", "docs", to, "120000");
      rooted("docs/kb");
      expect((await web("alice").uiSources({ id: "rb-deploy-prod" })).sources, to).toEqual([{ state: "unchecked", reason: "the knowledge repository's config on GitHub couldn't be read, so where its pages are isn't known" }]);
    }
  });

  it("names none to someone who was taken off a team while its files were looked up", async () => {
    const path = `backup/${SECRET}`;
    const pin = push(path, "one\n", "2026-10-01T10:00:00Z");
    names([{ repo: "acme/knowledge", path, commit: pin }], "source_of_truth: code\n");
    push(path, "two\n", "2026-10-20T10:00:00Z");
    const service = t.service("sam");
    expect(await service.read({ id: "rb-deploy-prod" })).toMatchObject({ changed_sources: [{ path }] });
    // The team's members are read again between the two looks at who's asking.
    const identity = (service as unknown as { identity: IdentityProvider }).identity;
    const sam = await identity.get();
    let looks = 0;
    vi.spyOn(identity, "get").mockImplementation(async () => (looks++ ? { ...sam, teams: new Set([...sam.teams].filter((team) => team !== "security")) } : sam));
    const read = await service.read({ id: "rb-deploy-prod" });
    expect(read).toMatchObject({ source_unchecked: true, source_of_truth: { where: "code" } });
    expect(JSON.stringify(read)).not.toContain("secret-plan");
    vi.restoreAllMocks();
    service.close();
  });

  it("shows no text of a file that was one of the pages at the commit named", async () => {
    const config = t.gh.file(".knowledge/config.yaml")!;
    t.gh.push("main", ".knowledge/config.yaml", config.replace(/^knowledge_root:.*$/m, "knowledge_root: handbook"));
    const pin = push("handbook/plan.md", "Zanzibar\n", "2026-10-01T10:00:00Z");
    t.gh.push("main", ".knowledge/config.yaml", config);
    names([{ repo: "acme/knowledge", path: "handbook/plan.md", commit: pin }]);
    push("handbook/plan.md", "moved\n", "2026-10-20T10:00:00Z");
    const r = await web("alice").uiSourceChange({ id: "rb-deploy-prod", source: 0 });
    expect(r).toMatchObject({ state: "changed", why: "it was among the knowledge repository's pages at the commit this page names" });
    expect(JSON.stringify(r)).not.toContain("Zanzibar");
  });

  it("shows its lines as the page's own text is shown: what they say of a page the reader can't see is hidden, and noted for one who can", async () => {
    const pin = push("CODEOWNERS.txt", `/scripts/ @acme/platform\n\n# Security\n/${SECRET} @acme/security\n`, "2026-10-01T10:00:00Z");
    names([{ repo: "acme/knowledge", path: "CODEOWNERS.txt", commit: pin }]);
    push("CODEOWNERS.txt", `/scripts/ @acme/devex\n\n# Security\n/${SECRET} @acme/security\n`, "2026-10-20T10:00:00Z");
    const alice = await web("alice").uiSourceChange({ id: "rb-deploy-prod", source: 0 });
    expect(alice).toMatchObject({ before: expect.stringContaining("/scripts/ @acme/platform"), after: expect.stringContaining("/scripts/ @acme/devex") });
    expect(JSON.stringify(alice)).not.toContain("secret-plan");
    // Sam sees it, and may not then carry it to another page.
    const sam = web("sam");
    expect(await sam.uiSourceChange({ id: "rb-deploy-prod", source: 0 })).toMatchObject({ after: expect.stringContaining(SECRET) });
    await expect(sam.proposeEdit({ id: "rb-rollback-deploy", append: "One more line.", reason: "r" })).rejects.toMatchObject({ code: "forbidden" });
    // Where nothing else changed, that alone is said.
    push("CODEOWNERS.txt", `/scripts/ @acme/platform\n\n# Security\n/${SECRET} @acme/devex\n`, "2026-10-21T10:00:00Z");
    const only = await web("alice").uiSourceChange({ id: "rb-deploy-prod", source: 0 });
    expect(only).toMatchObject({ state: "changed", why: "what changed names a page you can't see, or is beside a line that does" });
    expect(JSON.stringify(only)).not.toContain("secret-plan");
  });

  it("names none whose path names a page the reader can't see: not in a list, a read, a verify or a refusal", async () => {
    const path = `backup/${SECRET}`;
    const pin = push(path, "one\n", "2026-10-01T10:00:00Z");
    names([{ repo: "acme/knowledge", path, commit: pin }]);
    push(path, "two\n", "2026-10-20T10:00:00Z");
    expect((await web("alice").uiSources({ id: "rb-deploy-prod" })).sources).toEqual([{ state: "unchecked", reason: "its path names a page you can't see" }]);
    const ask = await as("alice");
    const read = await ask("read", { id: "rb-deploy-prod" });
    expect(read.data).toMatchObject({ source_unchecked: true });
    const off = await ask("propose_edit", { id: "rb-deploy-prod", frontmatter: { sources: { remove: [{ path }] } }, reason: "r" });
    expect(off.error).toEqual({ code: "invalid", message: NOT_NAMED });
    const verified = await ask("verify", { id: "rb-deploy-prod" });
    expect(verified.data!.sources).toEqual({ repinned: [], left: [{ reason: "its path names a page you can't see" }] });
    for (const answer of [read, verified]) expect(JSON.stringify(answer)).not.toContain("secret-plan");
    // Naming it isn't refused for that: which paths are would say which are a hidden page's.
    push("backup/other.md", "one\n", "2026-10-21T10:00:00Z");
    const typed = async (file: string) => (await (await as("alice"))("propose_edit", { ...name([{ path: file }]), id: "rb-rollback-deploy" })).data!.sources.named.map((s: { path: string }) => s.path);
    expect([await typed(path), await typed("backup/other.md")]).toEqual([[path], ["backup/other.md"]]);
    // Sam, who sees that page, is told; and the session is then held to it.
    const sam = web("sam");
    expect((await sam.uiSources({ id: "rb-deploy-prod" })).sources).toMatchObject([{ path, state: "changed" }]);
    await expect(sam.proposeEdit({ id: "rb-rollback-deploy", append: "One more line.", reason: "r" })).rejects.toMatchObject({ code: "forbidden" });
  });

  it("a page whose truth is its files names one beside the pages to follow, and never one among them", async () => {
    const pin = push(SCRIPT, "blue\n", "2026-10-01T10:00:00Z");
    names([{ ...OWN, commit: pin }], "source_of_truth: code\n");
    const told = await (await as("alice"))("read", { id: "rb-deploy-prod" });
    expect(told.data!.source_of_truth).toEqual({ where: "code", files: [OWN] });
    // An old name of this repository: only GitHub's id says whose page it is.
    const fake = new FakeSourceRepos();
    fake.add("acme/wiki", { id: FAKE_REPO_ID });
    fake.commit("acme/wiki", { [SECRET]: "s" });
    t.gh.sources = fake;
    t.both(DEPLOY, t.gh.file(DEPLOY)!.replace(`repo: acme/knowledge\n    path: ${SCRIPT}`, `repo: acme/wiki\n    path: ${SECRET}`));
    const hidden = await (await as("alice"))("read", { id: "rb-deploy-prod" });
    expect(hidden.data).toMatchObject({ source_of_truth: { where: "code" }, source_unchecked: true });
    expect(hidden.data!.source_of_truth).not.toHaveProperty("files");
    expect(hidden.data!.note).toContain("This page follows other files, and Docsworth couldn't tell which they are.");
    expect(JSON.stringify(hidden)).not.toContain("secret-plan");
  });
});

it("a folder with no GitHub repository still names none, given by its path alone or not", async () => {
  const acme = copyAcme();
  try {
    writeFileSync(join(acme.root, "deploy.sh"), "blue\n");
    const env = { XDG_CONFIG_HOME: join(acme.root, "config"), XDG_STATE_HOME: join(acme.root, "state") };
    const service = new KnowledgeService(acme.root, IdentityProvider.fromEnv(loadConfig(acme.root), env, {}, acme.root), () => NOW);
    const refused = { code: "invalid", message: "`sources` names files in GitHub repositories, and this knowledge base is a folder with none of its own: leave it out" };
    await expect(service.proposeEdit({ id: "rb-deploy-prod", frontmatter: { sources: { add: [{ path: "deploy.sh" }] } }, reason: "r" })).rejects.toMatchObject(refused);
    await expect(service.draftPage({ type: "runbook", title: "Drain a node", owner_team: "platform", body: "b", reason: "r", sources: [{ path: "deploy.sh" }] })).rejects.toMatchObject(refused);
    service.close();
  } finally {
    acme.cleanup();
  }
});
