import { spawn, spawnSync } from "node:child_process";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, truncateSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { createRequire } from "node:module";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { loadConfig } from "../src/core/config.js";
import { GitHubClient } from "../src/core/github.js";
import { IdentityProvider } from "../src/core/identity.js";
import { initRepo } from "../src/core/init.js";
import { lintRepo } from "../src/core/lint.js";
import { localFilePath } from "../src/core/local-identity.js";
import { CANONICAL_BY_VERIFY } from "../src/core/local-writes.js";
import { createMcpServer } from "../src/core/mcp/server.js";
import { loadRepo } from "../src/core/repo.js";
import { KnowledgeService } from "../src/core/service.js";
import { LOCK, STORE } from "../src/core/store.js";
import { FakeGitHub } from "./fake-github.js";
import { acmeOnGitHub, copyAcme, NOW } from "./helpers.js";
import { png } from "./image-fixtures.js";

const cleanups: (() => void)[] = [];
const TSX = pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href;
const CLI = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
afterEach(() => cleanups.splice(0).forEach((c) => c()));

const DEPLOY = "knowledge/runbooks/deploy-production.md";
const HOTFIX = "knowledge/runbooks/hotfix-branch.md";
const CHANGED = "`rb-deploy-prod` changed on disk while this was written; try again";

/**
 * The acme example as a folder in no repository, and its local person: Luke, on `teams` for it,
 * named by a local.yaml of their own (never the folder's).
 */
function local(teams: string[] = ["platform"]) {
  const copy = copyAcme();
  cleanups.push(copy.cleanup);
  const home = mkdtempSync(join(tmpdir(), "docsworth-local-home-"));
  cleanups.push(() => rmSync(home, { recursive: true, force: true }));
  const env: NodeJS.ProcessEnv = { ...process.env, XDG_CONFIG_HOME: join(home, "config"), HOME: home, GIT_CONFIG_GLOBAL: join(home, "gitconfig"), GIT_CONFIG_NOSYSTEM: "1" };
  writeFileSync(join(home, "gitconfig"), "");
  mkdirSync(join(home, "config", "docsworth"), { recursive: true });
  writeFileSync(localFilePath(env), `name: Luke\nrepos:\n  - path: ${copy.root}\n    teams: [${teams.join(", ")}]\n`);
  const root = copy.root;
  const service = (surface: "stdio" | "http" = "stdio") => {
    const s = new KnowledgeService(root, IdentityProvider.fromEnv(loadConfig(root), env, {}, root), () => NOW);
    s.surface = surface;
    cleanups.push(() => s.close());
    return s;
  };
  return { root, env, service, read: (rel: string) => readFileSync(join(root, rel), "utf8"), write: (rel: string, text: string) => writeFileSync(join(root, rel), text) };
}

async function failure(p: Promise<unknown>): Promise<{ code: string; message: string }> {
  return p.then(
    () => ({ code: "none", message: "it didn't refuse" }),
    (e: { code?: string; message: string }) => ({ code: e.code ?? "internal", message: e.message }),
  );
}

describe("local mode: propose_edit writes to the folder (R4, R5, R8)", () => {
  it("writes the change in place and makes a canonical page a draft, in the same write", async () => {
    const { service, read } = local();
    const before = read(DEPLOY);
    const s = service();
    const r = await s.proposeEdit({ id: "rb-deploy-prod", edits: [{ old: "for at least 30 minutes", new: "for at least 45 minutes" }], reason: "Soak time is 45 minutes now." });
    expect(r).toEqual({ applied: true, id: "rb-deploy-prod", path: DEPLOY, status: "draft", history: expect.stringMatching(/^[0-9a-f]{40}$/), note: expect.stringContaining("docsworth verify knowledge/runbooks/deploy-production.md") });
    expect(read(DEPLOY)).toBe(before.replace("for at least 30 minutes", "for at least 45 minutes").replace("status: canonical", "status: draft"));
    // The version a person verified is kept beside it, for agents, until a person verifies the change.
    expect(read(".knowledge/verified/rb-deploy-prod.md")).toBe(before);
    // The next read is the version a person verified, citable, marked as having a change waiting:
    // the change itself isn't cited until a person verifies it.
    const next = await s.read({ id: "rb-deploy-prod" });
    expect(next).toMatchObject({ status: "canonical", citable: true, pending: true });
    expect(next.content).toContain("for at least 30 minutes");
    expect(next.content).not.toContain("for at least 45 minutes");
  });

  it("keeps the page's earlier state as its own version, by an outside edit, and the write as the local person's", async () => {
    const { service, read, write } = local();
    // An edit in a text editor just before the write, on a fresh server that has read no history.
    write(DEPLOY, read(DEPLOY).replace("# Deploy to production", "# Deploy to production\n\nEdited by hand."));
    const s = service();
    await s.proposeEdit({ id: "rb-deploy-prod", append: "One more step.", reason: "r" });
    const h = (await s.uiHistory({ id: "rb-deploy-prod" })) as { checked: boolean; commits: { author: string }[] };
    expect(h.checked).toBe(true);
    expect(h.commits.map((c) => c.author)).toEqual(["Luke", "edited outside Docsworth"]);
  });

  it("refuses to make a page canonical, by any argument: only verify does", async () => {
    const { service, read, write } = local();
    write(DEPLOY, read(DEPLOY).replace("status: canonical", "status: draft"));
    const s = service();
    const drafted = read(DEPLOY);
    for (const args of [
      { frontmatter: { status: "canonical" as const } },
      { content: drafted.replace("status: draft", "status: canonical") },
      { edits: [{ old: "status: draft", new: "status: canonical" }] },
    ])
      expect(await failure(s.proposeEdit({ id: "rb-deploy-prod", reason: "r", ...args }))).toEqual({ code: "forbidden", message: CANONICAL_BY_VERIFY });
    expect(read(DEPLOY)).toBe(drafted);
  });

  it("keeps a draft a draft, and a retired page deprecated", async () => {
    const { service, read } = local();
    const s = service();
    const r = await s.proposeEdit({ id: "rb-deploy-prod", frontmatter: { status: "deprecated" }, reason: "Replaced." });
    expect(r).toMatchObject({ applied: true, status: "deprecated" });
    expect(read(DEPLOY)).toContain("status: deprecated");
  });

  it("refuses pr_number, and takes draft and ignores it", async () => {
    const { service, read } = local();
    const s = service();
    expect(await failure(s.proposeEdit({ id: "rb-deploy-prod", append: "x", reason: "r", pr_number: 3 }))).toEqual({ code: "invalid", message: "there are no pull requests in local mode" });
    const r = await s.proposeEdit({ id: "rb-deploy-prod", append: "One more step.", reason: "r", draft: true });
    expect(r).toMatchObject({ applied: true, status: "draft" });
    expect(read(DEPLOY)).toContain("One more step.");
  });

  it("refuses an edit to a page whose audience changed on disk after it was resolved, the same whether the edit matches or not", async () => {
    const { service, read, write } = local();
    const original = read(DEPLOY);
    const narrowed = original.replace("owner_team: platform\n", "owner_team: platform\nacl: security\n");
    for (const form of [{ edits: [{ old: "30 minutes", new: "45 minutes" }] }, { edits: [{ old: "not on the page", new: "x" }] }, { append: "x" }]) {
      write(DEPLOY, original);
      const s = service();
      await s.read({ id: "rb-deploy-prod" }); // loaded, and resolved, as internal
      // Narrowed on disk since: the write resolves the page from the load, then reads the file.
      write(DEPLOY, narrowed);
      expect(await failure(s.proposeEdit({ id: "rb-deploy-prod", reason: "r", ...form }))).toEqual({ code: "unavailable", message: CHANGED });
      expect(read(DEPLOY)).toBe(narrowed);
    }
  });

  it("says that agents cite the verified version meanwhile only where they do: not of one past its review date", async () => {
    const { service, read, write } = local();
    const note = async (change: Parameters<KnowledgeService["proposeEdit"]>[0]) => ((await service().proposeEdit(change)) as { note?: string }).note;
    expect(await note({ id: "rb-hotfix", append: "More.", reason: "r" })).toMatch(/; until then agents are answered from its last verified version, which stays citable\.$/);
    write(DEPLOY, read(DEPLOY).replace(/^last_verified: .*$/m, "last_verified: 2025-01-01"));
    const { due, gate_reason } = (await service().read({ id: "rb-deploy-prod" })) as { due: string; gate_reason?: string };
    expect(gate_reason).toBe(`past review date (due ${due}), owned by platform`);
    // Moved too: what's said then is said in another place.
    expect(await note({ id: "rb-deploy-prod", append: "More.", move_to: "runbooks/deploy/production.md", reason: "r" })).toMatch(new RegExp(`; until then agents cite neither the change nor its last verified version \\(past review date \\(due ${due}\\), owned by platform\\)\\.$`));
    expect(await service().read({ id: "rb-deploy-prod" })).toMatchObject({ citable: false, gate_reason });
  });

  it("moves a page, keeping its status and its file's permissions, and rewrites the links to it", async () => {
    const { root, service, read } = local();
    chmodSync(join(root, DEPLOY), 0o600);
    const s = service();
    const r = await s.proposeEdit({ id: "rb-deploy-prod", move_to: "runbooks/deploy/production.md", reason: "Group them." });
    expect(r).toMatchObject({ applied: true, id: "rb-deploy-prod", path: "knowledge/runbooks/deploy/production.md", status: "canonical", moved: { from: DEPLOY, to: "knowledge/runbooks/deploy/production.md" } });
    expect((r as { links_updated: string[] }).links_updated).toContain("rb-rollback-deploy");
    expect(existsSync(join(root, DEPLOY))).toBe(false);
    expect(statSync(join(root, "knowledge/runbooks/deploy/production.md")).mode & 0o777).toBe(0o600);
    expect(read("knowledge/runbooks/rollback-deploy.md")).toContain("deploy/production.md");
  });

  it("moves a page, or writes a new one, where a path given from the folder's top says, as `read` gives a page's", async () => {
    const { root, service } = local();
    expect(await service().proposeEdit({ id: "rb-deploy-prod", move_to: "knowledge/runbooks/deploy/production.md", reason: "r" })).toMatchObject({ path: "knowledge/runbooks/deploy/production.md" });
    const d = await service().draftPage({ type: "runbook", title: "Drain a queue", owner_team: "platform", dir: "knowledge/runbooks/queues", body: "# Drain\n\n## Steps\n\n1. Pause.\n", reason: "r" });
    expect(d.path).toBe("knowledge/runbooks/queues/drain-a-queue.md");
    expect(existsSync(join(root, "knowledge/knowledge"))).toBe(false);
  });

  it("attaches a file, which makes a canonical page a draft", async () => {
    const { root, service, read } = local();
    const s = service();
    const image = png();
    const r = await s.proposeEdit({ id: "rb-deploy-prod", attachments: [{ name: "flow.png", data: image.toString("base64") }], append: "![The flow](deploy-production.assets/flow.png)", reason: "r" });
    expect(r).toMatchObject({ applied: true, status: "draft", attached: ["flow.png"] });
    expect(readFileSync(join(root, "knowledge/runbooks/deploy-production.assets/flow.png"))).toEqual(image);
    expect(read(DEPLOY)).toContain("status: draft");
  });
});

describe("local mode: draft_page writes a new page", () => {
  it("writes it as a draft, making its directory", async () => {
    const { root, service } = local();
    const s = service();
    const r = await s.draftPage({ type: "runbook", title: "Drain a queue", owner_team: "platform", dir: "runbooks/queues", body: "# Drain\n\n## Steps\n\n1. Pause.\n", reason: "r" });
    expect(r).toMatchObject({ applied: true, status: "draft", history: expect.stringMatching(/^[0-9a-f]{40}$/) });
    expect(r.path.startsWith("knowledge/runbooks/queues/")).toBe(true);
    expect(readFileSync(join(root, r.path), "utf8")).toContain(`id: ${r.id}`);
    expect(await s.read({ id: r.id })).toMatchObject({ status: "draft" });
  });

  it("one that replaces a page: agents given the old page are told once the new one is verified, not before", async () => {
    const { root, service } = local();
    const r = await service().draftPage({ type: "runbook", title: "Deploy with Argo", owner_team: "platform", body: "# Deploy with Argo\n\n## Steps\n\n1. Promote the canary.\n", reason: "r", supersedes: ["rb-hotfix"] });
    expect(readFileSync(join(root, r.path), "utf8")).toContain("supersedes:\n  - rb-hotfix\n");
    const told = () => service().read({ id: "rb-hotfix" });
    expect(await told()).toMatchObject({ citable: true });
    expect(await told()).not.toHaveProperty("superseded_by");
    expect(lintRepo(loadRepo(root), NOW).diagnostics.filter((d) => d.rule === "superseded-canonical")).toEqual([]);
    const web = service("http");
    await web.verify({ id: r.id, version: ((await web.uiPage({ id: r.id })) as { version: string }).version });
    expect(await told()).toMatchObject({ citable: true, superseded_by: [r.id] });
    // And its owners are asked to settle it.
    expect(lintRepo(loadRepo(root), NOW).diagnostics.filter((d) => d.rule === "superseded-canonical").map((d) => d.path)).toEqual([HOTFIX]);
  });

  const QUEUE = { type: "runbook", title: "Drain a queue", owner_team: "platform", body: "# Drain\n\n## Steps\n\n1. Pause.\n", reason: "r" } as const;
  const duplicates = (root: string) => lintRepo(loadRepo(root), NOW).diagnostics.filter((d) => d.rule === "duplicate-id");

  it("names it from the title, and numbers the same title drafted again", async () => {
    const { root, service } = local();
    const a = await service().draftPage(QUEUE);
    const b = await service().draftPage(QUEUE);
    expect([a.id, a.path, b.id, b.path]).toEqual(["rb-drain-a-queue", "knowledge/runbooks/drain-a-queue.md", "rb-drain-a-queue-2", "knowledge/runbooks/drain-a-queue-2.md"]);
    expect(duplicates(root)).toEqual([]);
  });

  it("numbers past a page whose frontmatter doesn't validate but still names the id", async () => {
    const { root, service, read, write } = local();
    write("knowledge/runbooks/queue-old.md", read(HOTFIX).replace(/^id: .*$/m, "id: rb-drain-a-queue").replace("type: runbook", "type: nonsense"));
    expect((await service().draftPage(QUEUE)).id).toBe("rb-drain-a-queue-2");
    expect(duplicates(root)).toEqual([]);
  });

  it("gives two drafts of one title, written at once into different directories, different ids: checked again under the lock", async () => {
    const { root, service } = local();
    // Two servers on one folder (an agent's and the web app's), each loaded before either writes.
    const [one, two] = [service(), service()];
    await Promise.all([one.list({}), two.list({})]);
    const both = await Promise.all([one.draftPage({ ...QUEUE, dir: "runbooks/a" }), two.draftPage({ ...QUEUE, dir: "runbooks/b" })]);
    expect(both.map((r) => r.id).sort()).toEqual(["rb-drain-a-queue", "rb-drain-a-queue-2"]);
    expect(duplicates(root)).toEqual([]);
  });
});

describe("local mode: verify is a person's act (R6)", () => {
  /** Every file under `root`, its bytes by path: what a call that writes nothing leaves as it was. */
  const files = (root: string) =>
    Object.fromEntries((readdirSync(root, { recursive: true }) as string[]).filter((f) => statSync(join(root, f)).isFile()).sort().map((f) => [f, readFileSync(join(root, f), "base64")]));

  it("an agent's verify, on stdio, writes nothing and hands the page to its person", async () => {
    const { root, service, read } = local();
    const agent = service("stdio");
    agent.pageLink = (id) => `http://127.0.0.1:4747/r/acme/p/${id}`;
    await agent.proposeEdit({ id: "rb-deploy-prod", append: "One more step.", reason: "r" });
    const before = files(root);
    const r = await agent.verify({ id: "rb-deploy-prod" });
    expect(r).toEqual({
      id: "rb-deploy-prod",
      path: DEPLOY,
      verified: false,
      needs_person: true,
      url: "http://127.0.0.1:4747/r/acme/p/rb-deploy-prod",
      command: `docsworth verify --dir ${root} ${join(root, DEPLOY)}`,
      message: expect.stringMatching(/^Not verified: .*on platform.*Give the user `url`/),
    });
    expect(files(root)).toEqual(before);
    expect(read(DEPLOY)).toContain("status: draft");
    // What agents cite is still the version a person verified.
    expect((await agent.read({ id: "rb-deploy-prod" })).content).not.toContain("One more step.");
  });

  it("without a page to open, says how to get one, and gives the command", async () => {
    const { root, service } = local();
    const r = (await service("stdio").verify({ id: "rb-deploy-prod" })) as Record<string, unknown>;
    expect(r).not.toHaveProperty("url");
    expect(r.message).toContain(`docsworth serve ${root}`);
    expect(r).toMatchObject({ verified: false, needs_person: true });
  });

  it("refuses an agent first what it refuses a person: the policy, a hidden page, another team's, a deprecated one", async () => {
    const { service, read, write } = local();
    const s = service("stdio");
    const hidden = await failure(s.verify({ id: "rb-rotate-db-creds" }));
    const unknown = await failure(s.verify({ id: "zzz" }));
    expect(hidden.code).toBe("not_found");
    expect({ ...hidden, message: hidden.message.replaceAll("rb-rotate-db-creds", "X") }).toEqual({ ...unknown, message: unknown.message.replaceAll("zzz", "X") });
    expect(await failure(local(["security"]).service("stdio").verify({ id: "rb-deploy-prod" }))).toMatchObject({ code: "forbidden", message: expect.stringMatching(/^only members of @acme\/platform can verify/) });
    write(DEPLOY, read(DEPLOY).replace("status: canonical", "status: deprecated"));
    expect(await failure(service("stdio").verify({ id: "rb-deploy-prod" }))).toEqual({ code: "invalid", message: "can't verify `rb-deploy-prod`: it's deprecated: verify doesn't make it citable again" });
    const off = local();
    const config = ".knowledge/config.yaml";
    off.write(config, `${off.read(config)}\npolicy:\n  writes: disabled\n`);
    expect((await failure(off.service("stdio").verify({ id: "rb-deploy-prod" }))).code).toBe("forbidden");
  });

  it("over a real `docsworth mcp`: the link is the login service's, and the command verifies from another directory", { timeout: 60_000 }, async () => {
    const { root, env, read } = local();
    // A space in the folder's path, so the command must quote it.
    const spaced = join(mkdtempSync(join(tmpdir(), "docsworth-local-spaced-")), "my kb");
    cleanups.push(() => rmSync(join(spaced, ".."), { recursive: true, force: true }));
    cpSync(root, spaced, { recursive: true });
    writeFileSync(localFilePath(env), `name: Luke\nrepos:\n  - path: ${spaced}\n    teams: [platform]\n`);
    writeFileSync(join(env.XDG_CONFIG_HOME!, "docsworth", "service.yaml"), `port: 4999\nrepos:\n  - path: ${spaced}\n    name: kb\n`);
    const client = new Client({ name: "agent", version: "0" });
    await client.connect(new StdioClientTransport({ command: process.execPath, args: ["--import", TSX, CLI, "--as-of", "2026-11-02", "mcp", spaced], env: env as Record<string, string>, stderr: "ignore" }));
    cleanups.push(() => void client.close());
    const r = (await client.callTool({ name: "verify", arguments: { id: "rb-deploy-prod" } })) as unknown as { isError?: boolean; structuredContent: { url: string; command: string } };
    expect(r.isError).toBeFalsy();
    expect(r.structuredContent.url).toBe("http://127.0.0.1:4999/r/kb/p/rb-deploy-prod");
    expect(readFileSync(join(spaced, DEPLOY), "utf8")).toBe(read(DEPLOY));
    // As a shell reads it, in a directory that isn't the folder.
    const run = spawnSync("sh", ["-c", r.structuredContent.command.replace(/^docsworth /, '"$NODE" --import "$TSX" "$CLI" ')], { cwd: tmpdir(), env: { ...env, NODE: process.execPath, TSX, CLI }, encoding: "utf8" });
    expect([run.status, run.stderr]).toEqual([0, ""]);
    expect(run.stdout).toContain("Verified 1 page");
  });

  it("and so is discarding a waiting change (R3): a person's, in the web app", async () => {
    const { service } = local();
    expect(await failure(service("stdio").discard({ id: "rb-deploy-prod", version: "0".repeat(40), verified_version: "0".repeat(40) }))).toEqual({
      code: "forbidden",
      message: "in local mode a person discards a waiting change, in the web app",
    });
  });

  it("needs the owning team in the person's local.yaml", async () => {
    const { service, env } = local(["security"]);
    const s = service("http");
    const { version } = (await s.uiPage({ id: "rb-deploy-prod" })) as { version: string };
    // It says which file and what to add, and the way that needs no team: the person's own terminal.
    expect(await failure(s.verify({ id: "rb-deploy-prod", version }))).toEqual({
      code: "forbidden",
      message: `only members of @acme/platform can verify \`rb-deploy-prod\`: add platform to this folder's teams in ${localFilePath(env)}, or verify it from a terminal in the folder: docsworth verify ${DEPLOY}`,
    });
  });

  it("names a terminal command that verifies the page as printed, a path starting with `-` too", async () => {
    // The command is run as the refusal prints it, in the folder: `docsworth verify -pages/…` was
    // read as an option (Codex's review), so a path like that gets `./`.
    const root = mkdtempSync(join(tmpdir(), "docsworth-local-dash-"));
    const home = mkdtempSync(join(tmpdir(), "docsworth-local-home-"));
    cleanups.push(() => [root, home].forEach((d) => rmSync(d, { recursive: true, force: true })));
    initRepo(root, { org: "local", team: "platform", knowledgeRoot: "-pages", now: NOW });
    const env: NodeJS.ProcessEnv = { ...process.env, XDG_CONFIG_HOME: join(home, "config"), XDG_STATE_HOME: join(home, "state"), HOME: home, GIT_CONFIG_GLOBAL: join(home, "gitconfig"), GIT_CONFIG_NOSYSTEM: "1" };
    writeFileSync(join(home, "gitconfig"), "");
    mkdirSync(join(home, "config", "docsworth"), { recursive: true });
    writeFileSync(localFilePath(env), `repos:\n  - path: ${root}\n    teams: [security]\n`);
    const s = new KnowledgeService(root, IdentityProvider.fromEnv(loadConfig(root), env, {}, root), () => NOW);
    s.surface = "http";
    cleanups.push(() => s.close());
    const { version } = (await s.uiPage({ id: "glossary" })) as { version: string };
    const { code, message } = await failure(s.verify({ id: "glossary", version }));
    expect([code, message]).toEqual(["forbidden", `only members of @local/platform can verify \`glossary\`: add platform to this folder's teams in ${localFilePath(env)}, or verify it from a terminal in the folder: docsworth verify ./-pages/glossary.md`]);
    const [, ...args] = message.split("in the folder: ")[1]!.split(" ");
    const run = spawnSync(process.execPath, ["--import", TSX, CLI, ...args], { cwd: root, env, encoding: "utf8" });
    expect([run.status, run.stderr, run.stdout.trim()]).toEqual([0, "", "Verified 1 page (0 already verified today, 0 left).\nNothing to commit: the folder isn't in git, so the change is in its files now."]);
  });

  it("makes a draft canonical again, dated today, at the version the person saw", async () => {
    const { service, read } = local();
    const agent = service("stdio");
    await agent.proposeEdit({ id: "rb-deploy-prod", append: "One more step.", reason: "r" });
    const person = service("http");
    const { version } = (await person.uiPage({ id: "rb-deploy-prod" })) as { version: string };
    const r = await person.verify({ id: "rb-deploy-prod", version });
    expect(r).toMatchObject({ applied: true, id: "rb-deploy-prod", path: DEPLOY, status: "canonical", last_verified: "2026-11-02" });
    expect(read(DEPLOY)).toContain("status: canonical");
    expect(read(DEPLOY)).toContain("last_verified: 2026-11-02");
    expect(await person.read({ id: "rb-deploy-prod" })).toMatchObject({ citable: true });
  });

  it("can't make canonical a version the person didn't see", async () => {
    const { service, read } = local();
    const person = service("http");
    const seen = ((await person.uiPage({ id: "rb-deploy-prod" })) as { version: string }).version;
    // An agent saves a change while the person reads the version before it.
    await service("stdio").proposeEdit({ id: "rb-deploy-prod", append: "An agent's step.", reason: "r" });
    expect(await failure(person.verify({ id: "rb-deploy-prod", version: seen }))).toEqual({
      code: "unavailable",
      message: "`rb-deploy-prod` changed since you opened it; reload it and read the change before verifying",
    });
    expect(read(DEPLOY)).toContain("status: draft");
  });

  it("needs the version it verifies", async () => {
    const { service } = local();
    expect(await failure(service("http").verify({ id: "rb-deploy-prod" }))).toEqual({ code: "invalid", message: "in local mode, verify needs `version`: the page's version as you read it (`ui_page`)" });
  });
});

describe("local mode: the folder's lock", () => {
  it("refuses a write while another process holds the lock, and writes nothing", async () => {
    const { root, service, read } = local();
    const holder = spawn("sleep", ["60"], { stdio: "ignore" });
    cleanups.push(() => holder.kill());
    writeFileSync(join(root, LOCK), JSON.stringify({ pid: holder.pid, host: hostname(), at: new Date().toISOString(), token: "theirs" }));
    const before = read(DEPLOY);
    const r = await failure(service().proposeEdit({ id: "rb-deploy-prod", append: "x", reason: "r" }));
    expect(r).toEqual({ code: "unavailable", message: `another Docsworth write to this folder is in progress (pid ${holder.pid}); try again` });
    expect(read(DEPLOY)).toBe(before);
  }, 30_000);
});

describe("local mode in a git checkout (R9)", () => {
  it("writes the work tree, commits nothing, and keeps no store", async () => {
    const { root, service, read } = local();
    const git = (...args: string[]) => spawnSync("git", ["-C", root, ...args], { encoding: "utf8", env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com" } });
    git("init", "-q", "-b", "main");
    git("add", "-A");
    git("commit", "-q", "-m", "seed");
    const head = git("rev-parse", "HEAD").stdout;
    const refs = git("for-each-ref").stdout;
    const r = await service().proposeEdit({ id: "rb-deploy-prod", append: "One more step.", reason: "r" });
    expect(r).toMatchObject({ applied: true, history: null });
    expect(read(DEPLOY)).toContain("One more step.");
    // The page's verified copy is the folder's to commit with the draft (A13): nothing ignores it.
    expect(git("status", "--porcelain").stdout).toBe(` M ${DEPLOY}\n?? .knowledge/verified/\n`);
    expect(git("rev-parse", "HEAD").stdout).toBe(head);
    expect(git("for-each-ref").stdout).toBe(refs);
    expect(existsSync(join(root, STORE))).toBe(false);
  });
});

describe("R4: a write refused locally is refused as on GitHub, with the same code and message", () => {
  // Each refusal input once on a GitHub-mode service (FakeGitHub over the same files) and once in
  // the folder; a message naming the base names `main` on GitHub and `disk` locally.
  const CASES: [string, (s: KnowledgeService) => Promise<unknown>][] = [
    ["no reason", (s) => s.proposeEdit({ id: "rb-deploy-prod", append: "x", reason: " " })],
    ["two kinds of change", (s) => s.proposeEdit({ id: "rb-deploy-prod", append: "x", body: "y", reason: "r" })],
    ["an empty append", (s) => s.proposeEdit({ id: "rb-deploy-prod", append: "  ", reason: "r" })],
    ["a hidden page", (s) => s.proposeEdit({ id: "rb-rotate-db-creds", append: "x", reason: "r" })],
    ["an unknown page", (s) => s.proposeEdit({ id: "no-such-page", append: "x", reason: "r" })],
    ["an edit that matches nothing", (s) => s.proposeEdit({ id: "rb-deploy-prod", edits: [{ old: "not on the page", new: "x" }], reason: "r" })],
    ["an edit that changes nothing", (s) => s.proposeEdit({ id: "rb-deploy-prod", edits: [{ old: "30 minutes", new: "30 minutes" }], reason: "r" })],
    ["a protected field", (s) => s.proposeEdit({ id: "rb-deploy-prod", edits: [{ old: "owner_team: platform", new: "owner_team: sre" }], reason: "r" })],
    ["a field set to what it is", (s) => s.proposeEdit({ id: "rb-deploy-prod", frontmatter: { review_every: "90d" }, reason: "r" })],
    ["a polish that changes a number", (s) => s.proposeEdit({ id: "rb-deploy-prod", polish: true, body: "# Deploy to production\n\nWait 45 minutes.\n", reason: "r" })],
    ["a move into another team's place", (s) => s.proposeEdit({ id: "rb-deploy-prod", move_to: "runbooks/payments-deploy.md", reason: "r" })],
    ["a move onto a page", (s) => s.proposeEdit({ id: "rb-deploy-prod", move_to: "runbooks/rollback-deploy.md", reason: "r" })],
    ["a move with a dot segment", (s) => s.proposeEdit({ id: "rb-deploy-prod", move_to: "../outside.md", reason: "r" })],
    ["an attachment not linked", (s) => s.proposeEdit({ id: "rb-deploy-prod", attachments: [{ name: "flow.png", data: png().toString("base64") }], reason: "r" })],
    ["an attachment of the wrong kind", (s) => s.proposeEdit({ id: "rb-deploy-prod", attachments: [{ name: "notes.txt", data: "eA==" }], reason: "r" })],
    ["a draft of an ADR", (s) => s.draftPage({ type: "adr" as never, title: "T", owner_team: "platform", body: "x", reason: "r" })],
    ["a draft for a team CODEOWNERS doesn't give the place", (s) => s.draftPage({ type: "runbook", title: "T", owner_team: "sre", dir: "guides", body: "x", reason: "r" })],
    ["a draft for an audience the caller isn't in", (s) => s.draftPage({ type: "runbook", title: "T", owner_team: "platform", acl: "security", body: "x", reason: "r" })],
  ];

  it.each(CASES)("%s", async (_, call) => {
    const acme = acmeOnGitHub();
    cleanups.push(acme.cleanup);
    const gh = new FakeGitHub("acme/knowledge", "acme", { alice: { login: "alice", teams: ["platform"], push: true } }, acme.root);
    const onGitHub = new KnowledgeService(acme.root, new IdentityProvider(loadConfig(acme.root), new GitHubClient("alice", { fetch: gh.fetch })), () => NOW);
    cleanups.push(() => onGitHub.close());
    const there = await failure(call(onGitHub));
    const { service, root } = local(["platform"]);
    const before = readFileSync(join(root, DEPLOY), "utf8");
    const here = await failure(call(service()));
    expect(there.code).not.toBe("none");
    expect(here).toEqual({ code: there.code, message: there.message.replaceAll(" on main", " on disk") });
    expect(readFileSync(join(root, DEPLOY), "utf8")).toBe(before);
    expect(gh.violations).toEqual([]);
  });
});

describe("local mode: Codex's review of the branch", () => {
  // The version a person verifies covers the page's attachments too: on a draft, an agent can add a
  // file the page already links to without changing the page's Markdown.
  it("refuses to verify a draft whose attachments changed since the person opened it", async () => {
    const { root, service, read, write } = local();
    write(DEPLOY, read(DEPLOY).replace("status: canonical", "status: draft").replace("# Deploy to production", "# Deploy to production\n\n![The flow](deploy-production.assets/flow.png)"));
    const person = service("http");
    const seen = ((await person.uiPage({ id: "rb-deploy-prod" })) as { version: string }).version;
    const r = await service("stdio").proposeEdit({ id: "rb-deploy-prod", attachments: [{ name: "flow.png", data: png().toString("base64") }], reason: "r" });
    expect(r).toMatchObject({ applied: true, attached: ["flow.png"], status: "draft" });
    expect(existsSync(join(root, "knowledge/runbooks/deploy-production.assets/flow.png"))).toBe(true);
    expect(await failure(person.verify({ id: "rb-deploy-prod", version: seen }))).toEqual({
      code: "unavailable",
      message: "`rb-deploy-prod` changed since you opened it; reload it and read the change before verifying",
    });
    expect(read(DEPLOY)).toContain("status: draft");
    // Opened again, it verifies.
    const now = ((await service("http").uiPage({ id: "rb-deploy-prod" })) as { version: string }).version;
    expect(now).not.toBe(seen);
    expect(await service("http").verify({ id: "rb-deploy-prod", version: now })).toMatchObject({ applied: true, status: "canonical" });
  });

  it("drafts the first page of a folder whose knowledge root isn't there yet", async () => {
    const { root, service } = local();
    rmSync(join(root, "knowledge"), { recursive: true });
    const r = await service().draftPage({ type: "runbook", title: "First", owner_team: "platform", body: "# First\n\n## Steps\n\n1. Begin.\n", reason: "r" });
    expect(r).toMatchObject({ applied: true, status: "draft" });
    expect(readFileSync(join(root, r.path), "utf8")).toContain("# First");
  });
});

describe("local mode: Codex's third review", () => {
  // A page's version reads its attachments; a directory of them that can't be listed (or whose
  // files can't be looked at) still leaves the page readable, with a version.
  it.each([
    ["can't be listed", 0o000],
    ["can be listed but not searched", 0o600],
  ])("opens a page whose attachments directory %s", async (_, mode) => {
    const { root, service } = local();
    const dir = join(root, "knowledge/runbooks/deploy-production.assets");
    mkdirSync(join(dir, "nested"), { recursive: true });
    writeFileSync(join(dir, "flow.png"), "png");
    chmodSync(dir, mode);
    cleanups.unshift(() => chmodSync(dir, 0o700));
    const page = (await service("http").uiPage({ id: "rb-deploy-prod" })) as { id: string; version?: string };
    expect(page.id).toBe("rb-deploy-prod");
    expect(page.version).toMatch(/^[0-9a-f]{40}$/);
  });
});

describe("local mode: Codex's fourth review", () => {
  // A local.yaml broken while the server runs refuses the next write by name, at the MCP boundary
  // too: the person has to find the file and the line to fix it.
  it("says which file and line refused, when local.yaml breaks while the server runs", async () => {
    const { root, env, service } = local();
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await createMcpServer(service()).connect(serverSide);
    const client = new Client({ name: "local-test", version: "0" });
    await client.connect(clientSide);
    cleanups.push(() => void client.close());
    writeFileSync(localFilePath(env), "name: Luke\nname: Twice\n");
    const r = (await client.callTool({ name: "propose_edit", arguments: { id: "rb-deploy-prod", append: "x", reason: "r" } })) as { isError?: boolean; structuredContent?: { error: { code: string; message: string } } };
    expect(r.isError).toBe(true);
    expect(r.structuredContent!.error.code).toBe("unavailable");
    expect(r.structuredContent!.error.message.startsWith(`${localFilePath(env)}, line 2: `)).toBe(true);
    expect(readFileSync(join(root, DEPLOY), "utf8")).not.toContain("\nx\n");
  });
});

describe("local mode: Codex's fifth review", () => {
  // An attachment past the limit (put there outside Docsworth) is never read by a write: a move of its
  // page is refused, clearly, before anything is written. A sparse file that can't be read: reading
  // it would fail with EACCES, not this refusal.
  it("refuses to move a page whose attachment is past the limit, reading none of it", async () => {
    const { root, service, read } = local();
    const dir = join(root, "knowledge/runbooks/deploy-production.assets");
    mkdirSync(dir);
    const big = join(dir, "huge.png");
    writeFileSync(big, "");
    truncateSync(big, 64 * 1024 * 1024);
    chmodSync(big, 0o000);
    cleanups.unshift(() => chmodSync(big, 0o600));
    const before = read(DEPLOY);
    expect(await failure(service().proposeEdit({ id: "rb-deploy-prod", move_to: "runbooks/deploy/production.md", reason: "r" }))).toEqual({
      code: "invalid",
      message: "`knowledge/runbooks/deploy-production.assets/huge.png` is over 5 MiB, which a move in the folder doesn't carry: move the page by hand",
    });
    expect(read(DEPLOY)).toBe(before);
    expect(existsSync(join(root, "knowledge/runbooks/deploy"))).toBe(false);
  });
});

describe("local mode: Codex's sixth review", () => {
  it("verifies a page already verified today, changing nothing, as the CLI does", async () => {
    const { service, read } = local();
    const person = service("http");
    const v1 = ((await person.uiPage({ id: "rb-deploy-prod" })) as { version: string }).version;
    expect(await person.verify({ id: "rb-deploy-prod", version: v1 })).toMatchObject({ applied: true, status: "canonical", last_verified: "2026-11-02" });
    const after = read(DEPLOY);
    const again = service("http");
    const v2 = ((await again.uiPage({ id: "rb-deploy-prod" })) as { version: string }).version;
    expect(await again.verify({ id: "rb-deploy-prod", version: v2 })).toMatchObject({ applied: true, status: "canonical", last_verified: "2026-11-02", unchanged: true });
    expect(read(DEPLOY)).toBe(after);
  });
});
