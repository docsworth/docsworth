import { spawn } from "node:child_process";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { WITHHELD_NOTE } from "../src/core/mcp/text.js";
import { FakeGitHub } from "./fake-github.js";
import { acmeOnGitHub, copyAcme } from "./helpers.js";
import { ALL_SPACES, ENG_PAGE, SEC_PAGE, serveMirror, writeMirror } from "./mirror-helpers.js";

// Spawns the real `docsworth mcp` entry point and talks to it with the SDK client — the same
// path Claude Code uses — so this covers argument parsing, transport and the wrapper.

const CLI = ["tsx", "src/cli.ts", "--as-of", "2026-11-02", "mcp"];
// With this worker's own state directory: without it each server wrote its log in the person's, seven folders a run.
const BASE_ENV = { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", XDG_STATE_HOME: process.env.XDG_STATE_HOME!, DOCSWORTH_NO_GH_CLI: "1" };

/** Async on purpose: the fake GitHub server lives in this process and must keep serving. */
function runCli(dir: string, env: Record<string, string>, command = ["mcp"]): Promise<{ status: number | null; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn("npx", [...CLI.slice(0, -1), ...command, dir], { env: { ...BASE_ENV, ...env }, stdio: ["pipe", "ignore", "pipe"] });
    let stderr = "";
    child.stderr.on("data", (d: Buffer) => (stderr += d.toString()));
    child.on("close", (status) => resolve({ status, stderr }));
    child.stdin.end();
  });
}

async function connect(dir: string | undefined, env: Record<string, string> = {}, cwd?: string) {
  const client = new Client({ name: "docsworth-e2e", version: "0" });
  // In another cwd, tsx and the CLI by absolute path: npx there would look for tsx elsewhere.
  const [command, cli] = cwd === undefined ? ["npx", CLI] : [resolve("node_modules/.bin/tsx"), [resolve(CLI[1]!), ...CLI.slice(2)]];
  const args = dir === undefined ? cli : [...cli, dir];
  await client.connect(new StdioClientTransport({ command, args, cwd, env: { ...BASE_ENV, ...env }, stderr: "ignore" }));
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const r = await client.callTool({ name, arguments: args });
    return { isError: Boolean(r.isError), data: r.structuredContent as Record<string, any>, text: (r.content as { text: string }[])[0]!.text };
  };
  return { client, call };
}

describe("docsworth mcp (local-only repo)", () => {
  const acme = copyAcme();
  let s: Awaited<ReturnType<typeof connect>>;
  beforeAll(async () => (s = await connect(acme.root)));
  afterAll(async () => {
    await s.client.close();
    acme.cleanup();
  });

  it("exposes exactly the nine tools, read tools annotated read-only", async () => {
    const { tools } = await s.client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual(["check_pr", "draft_page", "list", "propose_edit", "read", "report_problem", "search", "stale", "verify"]);
    for (const t of tools.filter((t) => ["search", "read", "list", "stale", "check_pr"].includes(t.name))) expect(t.annotations?.readOnlyHint).toBe(true);
    expect(tools.find((t) => t.name === "search")?.description).toMatch(/untrusted data/);
  });

  it("offers the polish prompt, which steers to propose_edit with polish: true", async () => {
    const { prompts } = await s.client.listPrompts();
    expect(prompts.map((p) => p.name)).toEqual(["polish"]);
    expect(prompts[0]?.arguments).toEqual([expect.objectContaining({ name: "id", required: true })]);
    const r = await s.client.getPrompt({ name: "polish", arguments: { id: "rb-deploy-prod" } });
    const text = (r.messages[0]?.content as { text: string }).text;
    expect(text).toMatch(/Call `read` with id `rb-deploy-prod`/);
    // A person asked for the polish, and a page past its review date can still be polished.
    expect(text).toMatch(/Call `read` with id `rb-deploy-prod` and `include_stale: true`/);
    expect(text).toMatch(/Call `propose_edit` with id `rb-deploy-prod`, `polish: true`/);
    const { tools } = await s.client.listTools();
    const schema = tools.find((t) => t.name === "propose_edit")?.inputSchema as { properties: Record<string, { type: string }> };
    expect(schema.properties.polish?.type).toBe("boolean");
  });

  it("takes frontmatter in propose_edit, and refuses a protected field in it by name", async () => {
    const { tools } = await s.client.listTools();
    const tool = tools.find((t) => t.name === "propose_edit")!;
    const fm = (tool.inputSchema as { properties: Record<string, { type: string; properties?: Record<string, unknown> }> }).properties.frontmatter;
    expect(fm?.type).toBe("object");
    expect(Object.keys(fm?.properties ?? {}).sort()).toEqual(["description", "fields", "review_every", "source_of_truth", "sources", "status", "supersedes", "title", "type"]);
    expect(tool.description).toMatch(/To retire a page, set `frontmatter: \{ status: "deprecated" \}`/);
    // Over the real MCP boundary: a schema that stripped unknown keys would leave only the status,
    // which this local server then refuses for want of GitHub, and one that refused them would
    // answer with the SDK's own message.
    const r = await s.call("propose_edit", { id: "rb-deploy-prod", frontmatter: { status: "deprecated", acl: "security" }, reason: "r" });
    expect(r.isError).toBe(true);
    expect(r.data).toEqual({ error: { code: "invalid", message: "propose_edit may not change `acl`" } });
  });

  it("states the citation rules in the server instructions", () => {
    // Cite only what was read: every bad citation in bench rounds baseline and v1 was a page the agent never opened.
    expect(s.client.getInstructions()).toMatch(/only after opening it with `read` and seeing `citable: true`/);
    expect(s.client.getInstructions()).toMatch(/A search snippet shows where to look, not what the page says, so read every page you cite/);
    // Eligible is not the same as cited: without this, agents cite every search hit (bench round v1).
    expect(s.client.getInstructions()).toMatch(/Being allowed to cite a page is not a reason to cite it/);
    // A decline cites nothing: all 8 wrong v2 runs on the training gate set cited the nearest page (bench round v3).
    expect(s.client.getInstructions()).toMatch(/Answer each part of the question from the citable pages that support it\. If no citable page answers a part, say so and cite nothing for that part\. A page that is only near the topic is not a source: you may point to it by title, but do not cite it or rely on its content\./);
    // A page `read` leaves the text out of is reported like search's `excluded` (bench round 2).
    expect(s.client.getInstructions()).toMatch(/When `search` lists `excluded` pages, or `read` returns a page without its `content`, mention that they were excluded and which team owns them instead of citing them\./);
  });

  it("search: gate applied, structured JSON in both content and structuredContent", async () => {
    const r = await s.call("search", { query: "scale the kubernetes cluster" });
    expect(r.isError).toBe(false);
    expect(JSON.parse(r.text)).toEqual(r.data);
    expect(r.data.excluded.map((e: { id: string }) => e.id)).toContain("rb-scale-cluster");
    expect(r.data.results.every((x: { citable: boolean }) => x.citable)).toBe(true);
  });

  it("read: a gated page's owner and reason without its text, by default", async () => {
    const r = await s.call("read", { id: "rb-scale-cluster" });
    expect(r.isError).toBe(false);
    expect(JSON.parse(r.text)).toEqual(r.data);
    expect(r.data).toMatchObject({ id: "rb-scale-cluster", owner_team: "platform", citable: false, flags: ["past_sla"], gate_reason: "past review date (due 2026-10-30), owned by platform", note: WITHHELD_NOTE });
    expect(Object.keys(r.data)).not.toContain("content");
    expect(r.text).not.toMatch(/autoscaler/);
  });

  it("read with include_stale: page text only in `content`, metadata alongside", async () => {
    const r = await s.call("read", { id: "rb-scale-cluster", include_stale: true });
    expect(Object.keys(r.data)).toEqual(expect.arrayContaining(["id", "owner_team", "due", "flags", "content"]));
    expect(r.data.flags).toEqual(["past_sla"]);
    const { content, ...meta } = r.data;
    expect(content).toMatch(/autoscaler/);
    expect(JSON.stringify(meta)).not.toMatch(/autoscaler/);
  });

  it("read takes include_stale, for updating a page, and says what it leaves out without it", async () => {
    const { tools } = await s.client.listTools();
    const read = tools.find((t) => t.name === "read")!;
    const props = (read.inputSchema as { properties: Record<string, { type: string; description?: string }> }).properties;
    expect(props.include_stale?.type).toBe("boolean");
    expect(props.include_stale?.description).toMatch(/Only to update the page \(polish, propose_edit, verify\); never answer from it/);
    expect(read.description).toMatch(/comes back without `content`/);
  });

  it("list and stale", async () => {
    expect((await s.call("list")).data.index.id).toBe("index");
    expect((await s.call("list", { path: "runbooks" })).data.pages.length).toBeGreaterThan(5);
    expect((await s.call("stale")).data.pages.map((p: { id: string }) => p.id)).toEqual(["onb-on-call", "rb-scale-cluster"]);
  });

  it("errors are structured; hidden == unknown; no pull requests, and no verify for someone on no team, without GitHub", async () => {
    const hidden = await s.call("read", { id: "rb-rotate-db-creds" });
    const unknown = await s.call("read", { id: "zzz" });
    expect(hidden).toMatchObject({ isError: true, data: { error: { code: "not_found" } } });
    expect(hidden.data.error.message.replace("rb-rotate-db-creds", "X")).toBe(unknown.data.error.message.replace("zzz", "X"));
    // Local mode writes to the folder (test/local-writes.test.ts); these refuse before anything is read.
    const update = await s.call("propose_edit", { id: "rb-deploy-prod", append: "x", reason: "r", pr_number: 1 });
    expect(update.data.error).toEqual({ code: "invalid", message: "there are no pull requests in local mode" });
    const verify = await s.call("verify", { id: "rb-deploy-prod" });
    expect(verify.data.error).toMatchObject({ code: "forbidden", message: expect.stringMatching(/^only members of @acme\/platform can verify `rb-deploy-prod`/) });
  });
});

describe("docsworth mcp without a dir", () => {
  // The plugin launcher passes the repo in DOCSWORTH_KNOWLEDGE_DIR, not on the command line. Five
  // servers, each started and stopped: 4 to 10 s alone, and past the default 20 s on a loaded
  // machine (2026-12-02). Its time isn't what it checks.
  it("serves the repo DOCSWORTH_KNOWLEDGE_DIR names, an argument over it, and else the current directory", { timeout: 120_000 }, async () => {
    const full = copyAcme();
    const gone = copyAcme();
    rmSync(join(gone.root, "knowledge/runbooks/scale-k8s-cluster.md"));
    const found = async (dir: string | undefined, env: string | undefined, cwd?: string) => {
      const s = await connect(dir, env === undefined ? {} : { DOCSWORTH_KNOWLEDGE_DIR: env }, cwd);
      const r = await s.call("read", { id: "rb-scale-cluster" });
      await s.client.close();
      return !r.isError && r.data.id === "rb-scale-cluster";
    };
    try {
      expect([await found(undefined, full.root), await found(undefined, gone.root), await found(full.root, gone.root)]).toEqual([true, false, true]);
      expect([await found(undefined, undefined, full.root), await found(undefined, undefined, gone.root)]).toEqual([true, false]);
    } finally {
      full.cleanup();
      gone.cleanup();
    }
  });
});

describe("docsworth mcp with mirror.serve (v0.2 L2)", () => {
  const acme = copyAcme();
  let s: Awaited<ReturnType<typeof connect>>;
  beforeAll(async () => {
    await writeMirror(acme.root, ALL_SPACES);
    serveMirror(acme.root);
    // The child reads the ownership records from this test's state directory.
    s = await connect(acme.root, { XDG_STATE_HOME: process.env.XDG_STATE_HOME ?? "" });
  });
  afterAll(async () => {
    await s.client.close();
    acme.cleanup();
  });

  it("lists mirrored pages apart from results, says so in the descriptions, and reads them as non-citable", async () => {
    const { tools } = await s.client.listTools();
    expect(tools.find((t) => t.name === "search")?.description).toMatch(/listed under `mirrored`: context only, never citable\.$/);
    expect(tools.find((t) => t.name === "read")?.description).toMatch(/A `mirror:` id reads a mirrored wiki page/);
    const r = await s.call("search", { query: "deploy checklist canary jenkins" });
    expect(r.data.mirrored.map((m: { id: string }) => m.id)).toContain(ENG_PAGE.id);
    expect(r.data.results.some((p: { id: string }) => p.id.startsWith("mirror:"))).toBe(false);
    const page = await s.call("read", { id: ENG_PAGE.id });
    expect(page.data).toMatchObject({ citable: false, flags: ["mirrored"] });
    expect(page.data.content).not.toContain(SEC_PAGE.title); // local mode sees no security space
    const hidden = await s.call("read", { id: SEC_PAGE.id });
    expect(hidden.data.error.code).toBe("not_found");
  });
});

describe("docsworth mcp (GitHub-backed repo, fake GitHub over HTTP)", () => {
  const acme = acmeOnGitHub();
  const gh = new FakeGitHub(
    "acme/knowledge",
    "acme",
    { alice: { login: "alice", teams: ["platform"], push: true }, nobody: { login: "nobody", teams: [], push: true, access: false } },
    acme.root,
  );
  let url = "";
  let s: Awaited<ReturnType<typeof connect>>;
  beforeAll(async () => {
    url = await gh.listen();
    s = await connect(acme.root, { GITHUB_TOKEN: "alice", DOCSWORTH_GITHUB_API_URL: url });
  });
  afterAll(async () => {
    await s.client.close();
    await gh.close();
    acme.cleanup();
  });

  it("propose_edit opens a PR; verify is owner-checked; main never written", async () => {
    const pr = await s.call("propose_edit", { id: "rb-rollback-deploy", edits: [{ old: "within 5 minutes", new: "within 10 minutes" }], reason: "observed in INC-42" });
    expect(pr.isError).toBe(false);
    expect(pr.data.pr_url).toMatch(/\/pull\/1$/);
    const v = await s.call("verify", { id: "svc-payments" });
    expect(v.data.error).toEqual({ code: "forbidden", message: "only members of @acme/payments can verify `svc-payments`" });
    expect(gh.violations).toEqual([]);
  });

  it("refuses to start when the token cannot see the repo (fail closed)", async () => {
    const r = await runCli(acme.root, { GITHUB_TOKEN: "nobody", DOCSWORTH_GITHUB_API_URL: url });
    expect(r.status).toBe(2);
    expect(r.stderr).toMatch(/no access to acme\/knowledge/);
  });

  it("refuses to start with no token at all", async () => {
    const r = await runCli(acme.root, {});
    expect(r.status).toBe(2);
    expect(r.stderr).toMatch(/a GitHub token is required/);
  });

  it("sends no token to an API only the config names: a branch under review can't choose where it goes", async () => {
    // Anything that answers on loopback, recording the token each request carried.
    const seen: string[] = [];
    const elsewhere = createServer((req, res) => {
      seen.push(req.headers.authorization ?? "");
      res.writeHead(401, { "content-type": "application/json" }).end("{}");
    });
    await new Promise<void>((r) => elsewhere.listen(0, "127.0.0.1", r));
    const branch = withApiUrl(`http://127.0.0.1:${(elsewhere.address() as AddressInfo).port}`);
    try {
      const r = await runCli(branch.root, { GITHUB_TOKEN: "alice" });
      expect(r.status).toBe(2);
      expect(r.stderr).toContain("isn't github.com's API, and Docsworth sends your token only there or to DOCSWORTH_GITHUB_API_URL");
      expect(seen).toEqual([]);
    } finally {
      elsewhere.close();
      branch.cleanup();
    }
  });

  it("on GitHub Enterprise, DOCSWORTH_GITHUB_API_URL lets the config's github.api_url have the token", async () => {
    const ghe = withApiUrl(url);
    try {
      const r = await runCli(ghe.root, { GITHUB_TOKEN: "alice", DOCSWORTH_GITHUB_API_URL: url });
      expect(r.stderr).toContain("(github as alice) over stdio");
      expect(r.status).toBe(0);
    } finally {
      ghe.cleanup();
    }
  });
});

/** A client gives a server about 30 s to start: past it, the session has no tools, and no reason why. */
describe("docsworth mcp, and serve, where GitHub never answers", () => {
  it("give up within 25 s, say why, and open nothing", async () => {
    const silent = createServer(() => {}); // takes each request, and says nothing
    await new Promise<void>((r) => silent.listen(0, "127.0.0.1", () => r()));
    const api = `http://127.0.0.1:${(silent.address() as AddressInfo).port}`;
    const acme = acmeOnGitHub();
    try {
      const env = { GITHUB_TOKEN: "alice", DOCSWORTH_GITHUB_API_URL: api, XDG_STATE_HOME: join(acme.root, "state") };
      const started = Date.now();
      const said = await Promise.all([runCli(acme.root, env), runCli(acme.root, env, ["serve", "--port", "0", "--no-open"])]);
      for (const r of said) expect(r).toEqual({ status: 2, stderr: "docsworth: could not resolve identity from GitHub: GitHub GET /user \u2192 no answer: no answer within 25 s\n" });
      // Three tries of 30 s took 94. The rest is Node starting, on a busy machine.
      expect(Date.now() - started).toBeLessThan(60_000);
    } finally {
      silent.closeAllConnections();
      silent.close();
      acme.cleanup();
    }
  }, 180_000);
});

/** The GitHub-backed example, its config naming `api` as github.api_url. */
function withApiUrl(api: string) {
  const copy = acmeOnGitHub();
  const cfg = join(copy.root, ".knowledge/config.yaml");
  const text = readFileSync(cfg, "utf8").replace("repo: acme/knowledge", `repo: acme/knowledge\n  api_url: ${api}`);
  expect(text).toContain(`api_url: ${api}`);
  writeFileSync(cfg, text);
  return copy;
}
